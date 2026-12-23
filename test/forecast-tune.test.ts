// Phase 1 of the neural network plan: tunable model settings, the ranking score, the weekly tuner and its two
// endpoints. With the default setting, forecasts must be exactly what they were before this change.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleHttp } from '../core/app/http.ts';
import { DEFAULT_USER_SETTINGS } from '../core/config/settings.ts';
import { checkModelConfig, DEFAULT_MODEL, FEATURE_NAMES, modelConfigKey, type Features, type ModelConfig } from '../core/forecast/config.ts';
import { ForecastDb, eventId } from '../core/forecast/db.ts';
import { spearman } from '../core/forecast/evaluate.ts';
import { forecast, type LabeledEvent } from '../core/forecast/model.ts';
import { ForecastService } from '../core/forecast/service.ts';
import { tuneTimeframe } from '../core/forecast/tune.ts';
import { Store } from '../core/store/store.ts';
import { openSqlite } from '../runtimes/docker/sqlite.ts';
import { BASE, FakeWorld, MIN, envFor, makeEngine, runUntil } from './fake-world.ts';

const HOUR = 3_600_000;
const T0 = Date.UTC(2025, 0, 1);
const KEY = 'k'.repeat(40);

function rng(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

/**
 * Synthetic finished crosses: the max run depends strongly on rsi_14, which the default setting does not use, so a
 * tuner that works should find it. Moves scale with atr_pct, as the model expects.
 */
function events(symbols: readonly string[], perSide: number, seed = 7): LabeledEvent[] {
  const r = rng(seed);
  const out: LabeledEvent[] = [];
  for (const symbol of symbols) {
    for (const direction of ['up', 'down'] as const) {
      for (let i = 0; i < perSide; i++) {
        const f = {} as Features;
        for (const n of FEATURE_NAMES) f[n] = r() * 2 - 1;
        f.atr_pct = 0.5 + r();
        f.rsi_14 = 30 + 40 * r();
        f.crosses_50 = Math.floor(r() * 6);
        f.htf_align = r() < 0.5 ? -1 : 1;
        const mfe = f.atr_pct * (0.2 + 3 * Math.max(0, (f.rsi_14 - 50) / 20) + 0.3 * r());
        const candleStart = T0 + i * 4 * HOUR;
        out.push({
          symbol,
          timeframe: '15m',
          direction,
          candleStart,
          entry: 100,
          features: f,
          labels: { mfePct: mfe, maePct: 0.2, exitPct: mfe / 2, runBars: 10, runCapped: false, barsToPeak: 5, windowMaxPct: mfe, windowClosePct: mfe / 2, completeAtStart: candleStart + 2 * HOUR }
        });
      }
    }
  }
  return out;
}

describe('model settings', () => {
  it('the default setting is valid, and the checker rejects what the Worker must never use', () => {
    assert.ok(checkModelConfig(DEFAULT_MODEL).ok);
    const bad = (patch: Partial<Record<keyof ModelConfig, unknown>>): string[] => {
      const r = checkModelConfig({ ...DEFAULT_MODEL, ...patch });
      return r.ok ? [] : r.errors;
    };
    assert.match(bad({ features: ['no_such'] }).join(), /features/);
    assert.match(bad({ features: [] }).join(), /features/);
    assert.match(bad({ features: ['atr_pct', 'atr_pct'] }).join(), /features/);
    assert.match(bad({ kMin: 50, kMax: 20 }).join(), /kMin must not be above kMax/);
    assert.match(bad({ kMin: 2.5 }).join(), /kMin/);
    assert.match(bad({ uniformShare: 1 }).join(), /uniformShare/);
    assert.match(bad({ bandScale: Number.NaN }).join(), /bandScale/);
    assert.equal(checkModelConfig('x').ok, false);
    // Features come back in the fixed order, so the same set always has the same key.
    const r = checkModelConfig({ ...DEFAULT_MODEL, features: ['rsi_14', 'atr_pct'] });
    assert.ok(r.ok);
    if (r.ok) assert.deepEqual(r.value.features, ['atr_pct', 'rsi_14']);
    assert.notEqual(modelConfigKey(DEFAULT_MODEL), modelConfigKey({ ...DEFAULT_MODEL, bandScale: 1.1 }));
  });

  it('band scale moves only the 25% and 75% levels, and never below 0 for the max run', () => {
    const ev = events(['AAAUSD'], 80);
    const own = ev.filter(e => e.direction === 'up').slice(0, 60);
    const x = ev[70]!.features;
    const base = forecast(own, [], x, T0 + 500 * HOUR, DEFAULT_MODEL)!;
    const same = forecast(own, [], x, T0 + 500 * HOUR, { ...DEFAULT_MODEL, bandScale: 1 })!;
    assert.deepEqual(same, base);
    const wide = forecast(own, [], x, T0 + 500 * HOUR, { ...DEFAULT_MODEL, bandScale: 3 })!;
    assert.equal(wide.maxRun.p50, base.maxRun.p50);
    assert.ok(wide.maxRun.p75 - wide.maxRun.p50 > base.maxRun.p75 - base.maxRun.p50);
    assert.ok(wide.maxRun.p25 >= 0);
    assert.equal(wide.reach1, base.reach1);
  });
});

describe('ranking score', () => {
  it('is 1 for the same order, -1 for the reverse, and needs 10 pairs', () => {
    const up = Array.from({ length: 12 }, (_, i) => [i, i * 2] as [number, number]);
    assert.equal(spearman(up), 1);
    assert.equal(spearman(up.map(([a, b]) => [a, -b] as [number, number])), -1);
    assert.ok(Number.isNaN(spearman(up.slice(0, 9))));
    assert.ok(Number.isNaN(spearman(up.map(([a]) => [a, 5] as [number, number]))), 'a constant side says nothing');
  });
});

describe('weekly tuner', () => {
  it('finds a feature the default setting misses and is judged on crosses it never searched on', () => {
    const r = tuneTimeframe('15m', events(['AAAUSD', 'BBBUSD', 'CCCUSD'], 120), DEFAULT_MODEL);
    assert.ok(r.config.features.includes('rsi_14'), `features: ${r.config.features.join(',')}`);
    assert.ok(r.test.tuned.tested >= 100);
    assert.ok(r.gain >= 0.02, `gain ${r.gain}`);
    assert.ok(r.test.tuned.rank > r.test.current.rank, 'the tuned setting ranks crosses better');
    assert.equal(r.accepted, true, r.reason);
    assert.ok(checkModelConfig(r.config).ok, 'what it found passes the Worker check');
  });

  it('keeps the setting in use when there is too little to test, and stops at its deadline', () => {
    const small = tuneTimeframe('15m', events(['AAAUSD'], 60), DEFAULT_MODEL);
    assert.equal(small.accepted, false);
    assert.match(small.reason, /crosses to test/);
    const late = tuneTimeframe('15m', events(['AAAUSD', 'BBBUSD'], 60), DEFAULT_MODEL, { deadline: 0 });
    assert.equal(late.stoppedEarly, true);
    assert.deepEqual(late.config.features, DEFAULT_MODEL.features);
  });
});

function service(): { store: Store; db: ForecastDb; svc: ForecastService } {
  const store = new Store(openSqlite(':memory:'));
  store.migrate();
  const db = new ForecastDb(store.sql);
  return { store, db, svc: new ForecastService(db, { fast: 9, slow: 15 }) };
}

const tuned = (config: ModelConfig = { ...DEFAULT_MODEL, features: ['atr_pct', 'rsi_14'], bandScale: 1.2 }) => ({
  config,
  metrics: { events: 900, tested: 250, gain: 0.06, coverage: 0.5, rank: 0.3, loss: 0.9, currentLoss: 0.96 }
});

describe('tuned settings in the Worker', () => {
  it('are checked, stored per timeframe, used only at their margin, and can be reset', () => {
    const { svc, db } = service();
    const now = T0 + 1000 * HOUR;
    assert.deepEqual(svc.modelFor('15m', 0.05), DEFAULT_MODEL);
    const wrongMargin = svc.applyTuning({ margin: 0.04, tunedAt: now, models: { '15m': tuned() } }, 0.05, now);
    assert.ok(!wrongMargin.ok && wrongMargin.status === 409);
    const badConfig = svc.applyTuning({ margin: 0.05, tunedAt: now, models: { '15m': tuned(), '1h': tuned({ ...DEFAULT_MODEL, features: ['nope' as never] }) } }, 0.05, now);
    assert.ok(!badConfig.ok && badConfig.status === 422);
    assert.equal(db.tuning(), null, 'nothing is stored when any part is wrong');
    assert.ok(!svc.applyTuning({ margin: 0.05, tunedAt: now - 30 * 24 * HOUR, models: { '15m': tuned() } }, 0.05, now).ok, 'old results refused');

    const ok = svc.applyTuning({ margin: 0.05, tunedAt: now, models: { '15m': tuned() } }, 0.05, now);
    assert.ok(ok.ok);
    assert.deepEqual(svc.modelFor('15m', 0.05).features, ['atr_pct', 'rsi_14']);
    assert.deepEqual(svc.modelFor('1h', 0.05), DEFAULT_MODEL, 'other timeframes keep the default');
    assert.deepEqual(svc.modelFor('15m', 0.06), DEFAULT_MODEL, 'another margin uses the default');
    const st = svc.tuningStatus(0.05).find(t => t.timeframe === '15m')!;
    assert.equal(st.tuned && st.active, true);
    assert.equal(st.metrics?.gain, 0.06);

    // A fresh service reads it back from storage; a broken row falls back to the default.
    assert.deepEqual(new ForecastService(db, { fast: 9, slow: 15 }).modelFor('15m', 0.05).features, ['atr_pct', 'rsi_14']);
    db.setTuning('{"15m": {"config": {"features": ["x"]}}}');
    assert.deepEqual(new ForecastService(db, { fast: 9, slow: 15 }).modelFor('15m', 0.05), DEFAULT_MODEL);

    svc.resetTuning('15m');
    assert.deepEqual(svc.modelFor('15m', 0.05), DEFAULT_MODEL);
    assert.equal(db.tuning(), null);
  });

  it('download pages finished crosses at the margin, in id order', () => {
    const { svc, db } = service();
    const ev = events(['AAAUSD', 'BBBUSD'], 6);
    for (const e of ev) db.insertEvent({ ...e, id: eventId(e.symbol, '15m', e.candleStart, e.direction), marginPct: 0.05, source: 'replay', hidden: false, choppy: false, status: 'done' }, T0);
    const open = ev[0]!;
    db.insertEvent({ ...open, candleStart: T0 + 999 * HOUR, id: eventId('AAAUSD', '15m', T0 + 999 * HOUR, 'up'), labels: null, marginPct: 0.05, source: 'live', hidden: false, choppy: false, status: 'open' }, T0);
    const other = ev[1]!;
    db.insertEvent({ ...other, candleStart: T0 + 998 * HOUR, id: eventId('AAAUSD', '15m', T0 + 998 * HOUR, 'up'), marginPct: 0.07, source: 'replay', hidden: false, choppy: false, status: 'done' }, T0);
    const ids: string[] = [];
    let after = '';
    for (let page = 0; page < 10; page++) {
      const p = svc.exportPage(after, 0.05, 5);
      ids.push(...(p.events as { id: string }[]).map(e => e.id));
      if (!p.next) break;
      after = p.next;
    }
    assert.equal(ids.length, ev.length, 'open runs and other margins are left out');
    assert.deepEqual(ids, [...ids].sort());
    const first = svc.exportPage('', 0.05, 1).events[0] as { features: unknown[]; labels: { mfePct: number } };
    assert.equal(first.features.length, FEATURE_NAMES.length);
    assert.ok(Number.isFinite(first.labels.mfePct));
  });
});

describe('tuner endpoints', () => {
  const START = Date.UTC(2026, 9, 20, 3, 0, 3500);
  async function setup(key: string | null) {
    const w = new FakeWorld(START);
    w.coins.set('BTCUSD', { turnover: 400e6, price: () => 100 });
    const engine = makeEngine(w, 'Cloudflare', envFor({ forecastApiKey: key }));
    await runUntil(w, engine, START + MIN);
    return { w, engine };
  }
  const call = (engine: Parameters<typeof handleHttp>[1], path: string, init: RequestInit = {}) => handleHttp(new Request(`${BASE}${path}`, init), engine);

  it('are off without a key and need the key as a bearer token', async () => {
    const off = await setup(null);
    assert.equal((await call(off.engine, '/api/forecast/export')).status, 404);
    const on = await setup(KEY);
    assert.equal((await call(on.engine, '/api/forecast/export')).status, 403);
    assert.equal((await call(on.engine, '/api/forecast/export', { headers: { authorization: `Bearer ${KEY}x` } })).status, 403);
    const res = await call(on.engine, '/api/forecast/export?limit=10', { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { margin: number; events: unknown[]; next: string | null };
    assert.equal(body.margin, DEFAULT_USER_SETTINGS.signal.marginPct);
    assert.deepEqual([body.events, body.next], [[], null]);
  });

  it('store an uploaded setting, show it in the panel data, and refuse a bad one', async () => {
    const { w, engine } = await setup(KEY);
    const put = (body: unknown) => call(engine, '/api/forecast/tuning', { method: 'PUT', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const margin = DEFAULT_USER_SETTINGS.signal.marginPct;
    assert.equal((await put({ margin, tunedAt: w.now, models: { '15m': { config: { features: [] } } } })).status, 422);
    const ok = await put({ margin, tunedAt: w.now, models: { '1h': tuned() } });
    assert.equal(ok.status, 200);
    assert.deepEqual(((await ok.json()) as { applied: string[] }).applied, ['1h']);
    const panel = engine.forecastPanel();
    assert.equal(panel.tuning.find(t => t.timeframe === '1h')?.tuned, true);
    engine.resetForecastTuning(null, 'test');
    assert.equal(engine.forecastPanel().tuning.some(t => t.tuned), false);
  });
});
