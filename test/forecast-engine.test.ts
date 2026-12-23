// The forecast and choppy-market changes inside the running engine (fake Delta, Telegram and clock): what the owner
// approved on 2026-12-22. With every forecast setting at its default the older engine tests run unchanged.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TIMEFRAME_MS } from '../core/config/settings.ts';
import { envFor, FakeWorld, MIN, makeEngine, runUntil, settle } from './fake-world.ts';
import { openSqlite } from '../runtimes/docker/sqlite.ts';
import { utcDay, type SqlUsage } from '../core/store/sql.ts';

const TF = TIMEFRAME_MS['15m'];
const START = Date.UTC(2026, 9, 20, 3, 0, 0);
/** Sideways: a small wave every ~9 candles, so EMA 9 and 15 cross often (a choppy market). */
const zigzag = (t: number): number => 100 + Math.sin((t / TF) * 0.7) * 0.6;
const CONFIRMED = /✅ <b>CONFIRMED<\/b>/;
const REALTIME = /⚡ <b>REALTIME<\/b>/;

const HOUR = 60 * MIN;
/**
 * Sideways boxes (the owner's rule): every 6 hours one big 1h candle (3 points, about four ordinary 1h candles), then
 * five hours of the small wave inside its range. Crosses in the box hours read sideways; the big hour does not.
 */
function boxPrice(t: number): number {
  const k = Math.floor((t - START) / (6 * HOUR));
  const phase = t - START - k * 6 * HOUR;
  const up = k % 2 === 0;
  const before = up ? 100 : 101.5;
  if (phase < HOUR) return before + (up ? 3 : -3) * (phase / HOUR);
  return (up ? 101.5 : 100) + Math.sin((t / TF) * 0.7) * 0.6;
}

function world(price: (t: number) => number = zigzag): FakeWorld {
  const w = new FakeWorld(START - 60 * MIN + 3500);
  w.coins.set('ZIGUSD', { turnover: 300e6, price });
  return w;
}

describe('engine: choppy market (owner-approved)', () => {
  it('labels CONFIRMED alerts inside a big 1h candle as sideways when Hide choppy alerts is off', async () => {
    const w = world(boxPrice);
    const engine = makeEngine(w);
    await runUntil(w, engine, START + 12 * HOUR);
    const confirmed = w.sent().filter(t => CONFIRMED.test(t));
    const sideways = confirmed.filter(t => /⚠️ Market: sideways, inside the big 1h candle of \d+ [A-Z][a-z]+ \d\d:\d\d \([\d.]+ to [\d.]+\) for \d candles/.test(t));
    assert.ok(sideways.length > 0, 'crosses inside the box carry the sideways line');
    assert.ok(sideways.length < confirmed.length, 'crosses outside a box carry no line');
  });

  it('sends no sideways CONFIRMED or REALTIME alerts when Hide choppy alerts is on, and counts them', async () => {
    const w = world(boxPrice);
    const engine = makeEngine(w);
    assert.ok(engine.updateSettings('test', 'test', s => ({ ...s, forecast: { ...s.forecast, hideChoppy: true } })).ok);
    await runUntil(w, engine, START + 12 * HOUR);
    for (let m = 0; m < 30; m++) {
      w.now += MIN;
      w.tick('ZIGUSD');
      await engine.wake();
    }
    const texts = w.sent();
    assert.equal(texts.filter(t => /Market: sideways/.test(t)).length, 0, 'no sideways alert is sent');
    assert.ok(texts.some(t => CONFIRMED.test(t)), 'alerts outside a box still go out');
    const stats = engine.store.peekStats();
    assert.ok((stats.alerts_hidden_choppy ?? 0) > 0, 'hidden alerts are counted for the daily report');
  });
});

describe('engine: readings stored by the old choppy rule', () => {
  it('are not used after the update (the next close stores a sideways-box reading)', () => {
    const engine = makeEngine(world());
    engine.store.setMeta('chop:ZIGUSD|15m', JSON.stringify({ choppy: true, chop: 66, adx: 14, crosses50: 5 }));
    engine.store.setMeta('chop:ZIGUSD|5m', JSON.stringify({ choppy: true, box: { timeframe: '15m', start: START, high: 2, low: 1, size: 2, inside: 1 }, chop: 50, adx: 30, crosses50: 1 }));
    const chopOf = (k: string): unknown => (engine as unknown as { chopOf(k: string): unknown }).chopOf(k);
    assert.equal(chopOf('ZIGUSD|15m'), null);
    assert.equal((chopOf('ZIGUSD|5m') as { choppy: boolean }).choppy, true);
  });
});

describe('engine: Hide choppy keeps each alert story whole', () => {
  it('a REALTIME alert that was sent always gets its result, even when the close reads choppy', async () => {
    const w = world(boxPrice);
    const engine = makeEngine(w);
    assert.ok(engine.updateSettings('test', 'test', s => ({ ...s, forecast: { ...s.forecast, hideChoppy: true } })).ok);
    await runUntil(w, engine, START + 2 * 60 * MIN);
    // Each last close reads "not choppy" for the realtime decision, while every close itself is choppy.
    const chop = (engine as unknown as { chop: Map<string, unknown> }).chop;
    for (let m = 0; m < 6 * 60; m++) {
      chop.set('ZIGUSD|15m', null);
      w.now += MIN;
      w.heartbeat();
      w.tick('ZIGUSD');
      await engine.wake();
      w.now += 4000;
      await engine.wake();
    }
    const texts = w.sent();
    const realtime = texts.filter(t => REALTIME.test(t));
    assert.ok(realtime.length > 0, 'realtime alerts were sent');
    for (const r of realtime) {
      const close = /closes (\d\d:\d\d)/.exec(r)![1]!;
      const followed = texts.slice(texts.indexOf(r) + 1).some(t => (CONFIRMED.test(t) && t.includes(`–${close}`)) || t.includes(`at the ${close}`) || (/REALTIME CANCELLED/.test(t) && t.includes(close)));
      assert.ok(followed, `the ${close} realtime alert got its result`);
    }
  });
});

describe('engine: forecast replies (owner-approved)', () => {
  it('loads history in the background and replies to each CONFIRMED alert with its forecast', async () => {
    const w = world();
    w.coins.set('BTCUSD', { turnover: 900e6, price: t => 30000 + Math.sin(t / TF / 40) * 300 });
    const engine = makeEngine(w);
    assert.ok(engine.updateSettings('test', 'test', s => ({ ...s, forecast: { ...s.forecast, enabled: true } })).ok);
    await runUntil(w, engine, START + 10 * 60 * MIN);
    const panel = engine.forecastPanel();
    const zig = panel.models.find(m => m.symbol === 'ZIGUSD' && m.timeframe === '15m')!;
    assert.equal(zig.history, 1, 'a year of history loaded');
    assert.ok(zig.events.up + zig.events.down > 100, `learned runs ${zig.events.up + zig.events.down}`);

    const calls = w.telegram.filter(c => c.method === 'sendMessage');
    const forecasts = calls.filter(c => /🔮 <b>FORECAST<\/b>/.test(String(c.body.text)));
    assert.ok(forecasts.length > 0, 'forecasts were sent');
    for (const f of forecasts) {
      const reply = f.body.reply_parameters as { message_id: number } | undefined;
      assert.ok(reply, 'a forecast is a reply');
      const target = calls.find(c => CONFIRMED.test(String(c.body.text)) && w.telegram.indexOf(c) < w.telegram.indexOf(f));
      assert.ok(target, 'it comes after a CONFIRMED alert');
    }
  });

  it('runs background steps twice a minute while there is work, never close to the minute run', async () => {
    const w = world();
    const at: number[] = []; // when each forecast history request went out (alert start-up loads only ~10 days)
    const fetchFn = w.fetch;
    w.fetch = (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === '/v2/history/candles' && Number(u.searchParams.get('start')) * 1000 < w.now - 12 * 86_400_000) at.push(w.now);
      return fetchFn(url, init);
    };
    const engine = makeEngine(w);
    await runUntil(w, engine, START);
    assert.ok(engine.updateSettings('test', 'test', s => ({ ...s, forecast: { ...s.forecast, enabled: true } })).ok);
    // Like the Durable Object alarm: each wake-up happens when the engine last asked for one.
    const from = at.length;
    while (w.now < START + 10 * MIN) {
      w.now = Math.max(w.now + 1, w.wakes[w.wakes.length - 1] ?? w.now + MIN);
      w.heartbeat();
      await engine.wake();
      await settle();
    }
    at.splice(0, from);
    assert.ok(at.length >= 15, `history pages in 10 minutes: ${at.length}`);
    for (const t of at) {
      const second = (t % MIN) / 1000;
      assert.ok(second >= 20 && second < 40, `a step started at :${second.toFixed(1)}, too close to the minute run`);
    }
  });

  it('pauses forecast work for the rest of the UTC day near the free plan\'s daily limits; alerts keep running', async () => {
    const w = world();
    let deep = 0;
    const fetchFn = w.fetch;
    w.fetch = (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === '/v2/history/candles' && Number(u.searchParams.get('start')) * 1000 < w.now - 12 * 86_400_000) deep++;
      return fetchFn(url, init);
    };
    // Cloudflare's meter, as the Durable Object's driver reports it (Docker has none).
    const meter: SqlUsage = { day: '', read: 0, written: 0 };
    const base = openSqlite(':memory:');
    const db = { ...base, all: base.all.bind(base), run: base.run.bind(base), transaction: base.transaction.bind(base), usage: (now: number) => ({ ...meter, day: utcDay(now) }), restoreUsage: () => undefined };
    const engine = makeEngine(w, 'Cloudflare', envFor(), db);
    assert.ok(engine.updateSettings('test', 'test', s => ({ ...s, forecast: { ...s.forecast, enabled: true } })).ok);
    await runUntil(w, engine, START + 5 * MIN);
    assert.ok(deep > 0, 'history loads while there is room');
    assert.equal(engine.forecastPanel().paused, false);

    meter.written = 85_000; // the day's total reaches the forecast's share
    const at = deep;
    const alertsBefore = w.sent().filter(t => CONFIRMED.test(t)).length;
    await runUntil(w, engine, START + 3 * 60 * MIN);
    assert.equal(deep, at, 'no forecast downloads while paused');
    const panel = engine.forecastPanel();
    assert.equal(panel.paused, true);
    assert.equal(panel.usage?.written, 85_000);
    assert.ok(w.sent().filter(t => CONFIRMED.test(t)).length > alertsBefore, 'CONFIRMED alerts still go out');
    assert.equal(w.sent().filter(t => /🔮 <b>FORECAST<\/b>/.test(t)).length, 0, 'no forecast replies while paused');
    assert.equal(engine.store.recentLog(50).filter(l => l.kind === 'forecast_paused').length, 1, 'logged once for the day');
  });

  it('switching Forecast off stops every download', async () => {
    const w = world();
    let deep = 0; // candle requests reaching back more than two days: only the history download does that
    const fetchFn = w.fetch;
    w.fetch = (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === '/v2/history/candles' && Number(u.searchParams.get('start')) * 1000 < w.now - 2 * 86_400_000) deep++;
      return fetchFn(url, init);
    };
    const engine = makeEngine(w);
    assert.ok(engine.updateSettings('test', 'test', s => ({ ...s, forecast: { ...s.forecast, enabled: true } })).ok);
    await runUntil(w, engine, START + 5 * MIN);
    assert.ok(deep > 0, 'history download started');
    assert.ok(engine.updateSettings('test', 'test', s => ({ ...s, forecast: { ...s.forecast, enabled: false } })).ok);
    const at = deep;
    await runUntil(w, engine, START + 60 * MIN);
    assert.equal(deep, at, 'no history downloads while off');
  });
});

describe('engine: Cloudflare replacing the instance', () => {
  it('logs a replaced instance as a warning, not an error, and keeps real errors as errors', () => {
    const w = world();
    const engine = makeEngine(w);
    const lines: string[] = [];
    (engine.host as { print?: (line: string) => void }).print = line => lines.push(line);
    const fault = (err: unknown): void => (engine as unknown as { fault(where: string, e: unknown): void }).fault('wake', err);
    fault(new Error('Connection closed: this Durable Object instance is no longer active. Reconnect or retry the request.'));
    fault(new Error('Network connection lost.'));
    fault(new Error('something else broke'));
    assert.equal(lines.filter(l => l.startsWith('[Cloudflare] WARN wake: replaced')).length, 2);
    assert.equal(lines.filter(l => l.startsWith('[Cloudflare] ERROR wake: something else broke')).length, 1);
  });
});
