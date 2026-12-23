// Phases 3 and 4 of the neural network plan: the network inside the bot, behind the Neural network switch (off by
// default), and the weekly job's upload. With the switch off, forecasts must be exactly what they were before.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleHttp } from '../core/app/http.ts';
import { DEFAULT_USER_SETTINGS, storedSettings, validateUserSettings } from '../core/config/settings.ts';
import { DEFAULT_MODEL, FEATURE_NAMES, type Features } from '../core/forecast/config.ts';
import { trainFinal } from '../core/forecast/experiment.ts';
import { ForecastDb } from '../core/forecast/db.ts';
import { forecast, type LabeledEvent } from '../core/forecast/model.ts';
import { NN_INPUTS, checkNnModel, correctForecast, initNet, roundModel, seeded, type NnModel } from '../core/forecast/nn.ts';
import { ForecastService } from '../core/forecast/service.ts';
import { Store } from '../core/store/store.ts';
import { openSqlite } from '../runtimes/docker/sqlite.ts';
import { BASE, FakeWorld, MIN, envFor, makeEngine, runUntil } from './fake-world.ts';

const HOUR = 3_600_000;
const T0 = Date.UTC(2025, 0, 1);
const KEY = 'k'.repeat(40);

function model(seed = 1, nets = 2): NnModel {
  const rand = seeded(seed);
  return { version: 1, scaler: { median: new Array(NN_INPUTS).fill(0), iqr: new Array(NN_INPUTS).fill(1) }, nets: Array.from({ length: nets }, () => initNet(NN_INPUTS, rand)) };
}

function events(n: number): LabeledEvent[] {
  const r = seeded(5);
  return Array.from({ length: n }, (_, i) => {
    const f = {} as Features;
    for (const name of FEATURE_NAMES) f[name] = r() * 2 - 1;
    f.atr_pct = 0.5 + r();
    f.rsi_14 = 30 + 40 * r();
    const mfe = f.atr_pct * (0.2 + 3 * Math.max(0, (f.rsi_14 - 50) / 20) + 0.3 * r());
    const candleStart = T0 + i * 6 * HOUR;
    return { symbol: i % 2 ? 'AAAUSD' : 'BBBUSD', timeframe: '1h', direction: i % 4 < 2 ? 'up' : 'down', candleStart, entry: 100, features: f, labels: { mfePct: mfe, maePct: 0.2, exitPct: mfe / 2, runBars: 10, runCapped: false, barsToPeak: 5, windowMaxPct: mfe, windowClosePct: mfe / 2, completeAtStart: candleStart + 2 * HOUR } };
  });
}

const passing = (m: NnModel, at: number, extra: Record<string, unknown> = {}) => ({
  timeframe: '1h',
  margin: 0.05,
  trainedAt: at,
  blend: 0.5,
  metrics: { events: 2000, tested: 400, months: 3, gain: 0.05, coverage: 0.5, rank: 0.4 },
  model: m,
  ...extra
});

function service(): { db: ForecastDb; svc: ForecastService } {
  const store = new Store(openSqlite(':memory:'));
  store.migrate();
  const db = new ForecastDb(store.sql);
  return { db, svc: new ForecastService(db, { fast: 9, slow: 15 }) };
}

describe('Neural network switch', () => {
  it('is off by default and stays out of stored settings until it is turned on', () => {
    assert.equal(DEFAULT_USER_SETTINGS.forecast.neural, false);
    assert.equal(storedSettings(DEFAULT_USER_SETTINGS).forecast, undefined, 'older code keeps working');
    const on = { ...DEFAULT_USER_SETTINGS, forecast: { ...DEFAULT_USER_SETTINGS.forecast, enabled: true } };
    assert.equal((storedSettings(on).forecast as Record<string, unknown>).neural, undefined);
    const nn = { ...on, forecast: { ...on.forecast, neural: true } };
    const back = validateUserSettings(storedSettings(nn));
    assert.ok(back.ok && back.value.forecast.neural === true);
    assert.equal(validateUserSettings({ forecast: { neural: 'yes' } }).ok, false);
  });
});

describe('network in the forecast', () => {
  it('mixes in only the max run, window close and chances, by the blend, and keeps the bands in order', () => {
    const ev = events(400);
    const own = ev.filter(e => e.symbol === 'AAAUSD' && e.direction === 'up');
    const x = ev[399]!.features;
    const knn = forecast(own, [], x, T0 + 3000 * HOUR, DEFAULT_MODEL);
    assert.ok(knn, 'a plain forecast to start from');
    const m = model();
    assert.equal(correctForecast(m, 0, knn, x, '1h', 'up'), null, 'blend 0 means the plain forecast');
    assert.equal(correctForecast(m, 0.5, knn, { ...x, atr_pct: 0 }, '1h', 'up'), null, 'no ATR, no network');
    const half = correctForecast(m, 0.5, knn, x, '1h', 'up')!;
    const full = correctForecast(m, 1, knn, x, '1h', 'up')!;
    assert.deepEqual([half.windowMax, half.runBars, half.ownEvents, half.neighbours], [knn.windowMax, knn.runBars, knn.ownEvents, knn.neighbours]);
    assert.ok(Math.abs(half.maxRun.p50 - (knn.maxRun.p50 + full.maxRun.p50) / 2) < 1e-9);
    for (const f of [half, full]) {
      assert.ok(f.maxRun.p25 >= 0 && f.maxRun.p25 <= f.maxRun.p50 + 1e-9 && f.maxRun.p50 <= f.maxRun.p75 + 1e-9);
      assert.ok(f.reach1 >= 0 && f.reach1 <= 1);
    }
  });
});

describe('network storage in the Worker', () => {
  it('checks every upload against its shape and the gate, stores one timeframe per call, and can remove it', () => {
    const { svc, db } = service();
    const now = T0 + 1000 * HOUR;
    const m = model();
    assert.equal(svc.neuralFor('1h', 0.05), null);
    assert.ok(!svc.applyNeural(passing(m, now, { margin: 0.04 }), 0.05, now).ok, 'another margin');
    const broken = structuredClone(m);
    broken.nets[0]!.layers[1]!.w.pop();
    assert.ok(!svc.applyNeural(passing(broken, now), 0.05, now).ok, 'a wrong layer shape');
    const huge = structuredClone(m);
    huge.nets[0]!.layers[0]!.w[0] = 1e6;
    assert.ok(!svc.applyNeural(passing(huge, now), 0.05, now).ok, 'a runaway weight');
    const weak = svc.applyNeural(passing(m, now, { metrics: { events: 2000, tested: 400, months: 3, gain: 0.01, coverage: 0.5, rank: 0.4 } }), 0.05, now);
    assert.ok(!weak.ok && /gate/.test(weak.errors.join()), 'a network that missed the gate');
    assert.ok(!svc.applyNeural(passing(m, now - 30 * 24 * HOUR), 0.05, now).ok, 'an old upload');
    assert.equal(db.neural('1h'), null, 'nothing stored after a refusal');

    const ok = svc.applyNeural(passing(m, now), 0.05, now);
    assert.ok(ok.ok);
    assert.equal(svc.neuralFor('1h', 0.05)?.blend, 0.5);
    assert.equal(svc.neuralFor('1h', 0.06), null, 'another margin keeps the plain forecast');
    assert.equal(svc.neuralFor('15m', 0.05), null, 'other timeframes keep the plain forecast');
    const st = svc.neuralStatus(0.05).find(n => n.timeframe === '1h')!;
    assert.deepEqual([st.trained, st.active, st.metrics?.gain], [true, true, 0.05]);

    // A fresh service reads both rows back; a broken weights row means the plain forecast.
    const again = new ForecastService(db, { fast: 9, slow: 15 });
    assert.equal(again.neuralFor('1h', 0.05)?.metrics.tested, 400);
    db.setNeural('1h', '{"model": {}}');
    assert.equal(new ForecastService(db, { fast: 9, slow: 15 }).neuralFor('1h', 0.05), null);

    svc.resetNeural('1h');
    assert.equal(svc.neuralFor('1h', 0.05), null);
    assert.equal(svc.neuralStatus(0.05).some(n => n.trained), false);
    assert.equal(db.neuralIndex(), null);
  });

  it('accepts the rounded model the weekly job uploads, small enough for one request', () => {
    const final = trainFinal(events(400), {}, T0 + 3000 * HOUR, { seeds: 5, train: { epochs: 3 } });
    assert.ok(final, 'enough history to train');
    const rounded = roundModel(final.model);
    assert.ok(checkNnModel(rounded).ok);
    const size = JSON.stringify(passing(rounded, 0)).length;
    assert.ok(size < 200 * 1024, `upload is ${size} bytes`);
    assert.ok(Object.values(final.blends).every(g => g! >= 0 && g! <= 1));
  });
});

describe('network endpoint and panel', () => {
  const START = Date.UTC(2026, 9, 20, 3, 0, 3500);
  async function setup(key: string | null) {
    const w = new FakeWorld(START);
    w.coins.set('BTCUSD', { turnover: 400e6, price: () => 100 });
    const engine = makeEngine(w, 'Cloudflare', envFor({ forecastApiKey: key }));
    await runUntil(w, engine, START + MIN);
    return { w, engine };
  }
  const put = (engine: Parameters<typeof handleHttp>[1], body: unknown, auth = `Bearer ${KEY}`) =>
    handleHttp(new Request(`${BASE}/api/forecast/neural`, { method: 'PUT', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) }), engine);

  it('is off without the key, needs the key, and shows a stored network in the panel data', async () => {
    const off = await setup(null);
    assert.equal((await put(off.engine, {})).status, 404);
    const { w, engine } = await setup(KEY);
    assert.equal((await put(engine, {}, 'Bearer nope')).status, 403);
    const margin = DEFAULT_USER_SETTINGS.signal.marginPct;
    assert.equal((await put(engine, passing(model(), w.now, { margin, timeframe: '2h' }))).status, 400);
    const res = await put(engine, passing(roundModel(model()), w.now, { margin }));
    assert.equal(res.status, 200, await res.clone().text());
    const panel = engine.forecastPanel();
    assert.equal(panel.settings.neural, false, 'uploading does not turn the switch on');
    assert.equal(panel.neural.find(n => n.timeframe === '1h')?.trained, true);
    engine.resetForecastNeural(null, 'test');
    assert.equal(engine.forecastPanel().neural.some(n => n.trained), false);
  });
});
