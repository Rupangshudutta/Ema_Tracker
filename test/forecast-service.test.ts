// The forecast job end to end on a synthetic coin (history download, replay, labels, scores, the daily file), the
// new settings, the outbox replies and the choppy label. Alerts themselves are covered by the older test files,
// which run unchanged with the forecast settings at their defaults.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deliver, type Sender } from '../core/app/outbox.ts';
import { alertLine, renderAlert, renderDailyReport, type AlertPayload, type MessagePayload } from '../core/app/messages.ts';
import { DEFAULT_USER_SETTINGS, storedSettings, validateUserSettings, type UserSettings } from '../core/config/settings.ts';
import type { Candle } from '../core/domain/candles.ts';
import type { DeltaClient } from '../core/exchange/delta.ts';
import { buildEvents } from '../core/forecast/dataset.ts';
import { eventId, ForecastDb } from '../core/forecast/db.ts';
import { FEATURE_NAMES } from '../core/forecast/config.ts';
import { replayCrosses } from '../core/forecast/events.ts';
import { csvField, renderForecast } from '../core/forecast/render.ts';
import { BTC_SYMBOL, chopInfo, ForecastService, REPLAY_VERSION } from '../core/forecast/service.ts';
import type { TelegramResult } from '../core/notify/telegram.ts';
import { Store } from '../core/store/store.ts';
import { openSqlite } from '../runtimes/docker/sqlite.ts';

const PAIR = { fast: 9, slow: 15 };
const MIN15 = 15 * 60_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);

function walk(n: number, seed: number): number[] {
  let s = seed;
  const rnd = (): number => (s = (s * 16807) % 2147483647) / 2147483647 - 0.5;
  const out = [100];
  for (let i = 1; i < n; i++) out.push(out[i - 1]! * (1 + (Math.sin(i / 90) * 0.04 + rnd() * 0.8) / 100));
  return out;
}

function ohlc(closes: readonly number[]): Candle[] {
  return closes.map((close, i) => {
    const open = i ? closes[i - 1]! : close;
    const pad = close * 0.002;
    return { start: T0 + i * MIN15, open, high: Math.max(open, close) + pad, low: Math.min(open, close) - pad, close, volume: 100 + (i % 7) };
  });
}

/** A stand-in for Delta's candle endpoint over fixed series (only what the forecast job calls). */
function fakeDelta(series: Record<string, Candle[]>): { client: DeltaClient; calls: number } {
  const box = { client: null as unknown as DeltaClient, calls: 0 };
  box.client = {
    candles: async (symbol: string, _tf: string, count: number, nowMs: number) => {
      box.calls++;
      const from = nowMs - (count + 2) * MIN15;
      const value = (series[symbol] ?? []).filter(c => c.start >= from && c.start <= nowMs);
      return { ok: true, value, serverNow: nowMs, serverClock: false };
    }
  } as unknown as DeltaClient;
  return box;
}

const settings = (patch: Partial<UserSettings['forecast']> = {}): UserSettings => ({ ...structuredClone(DEFAULT_USER_SETTINGS), forecast: { ...DEFAULT_USER_SETTINGS.forecast, enabled: true, ...patch } });

function setup(): { store: Store; service: ForecastService; db: ForecastDb } {
  const store = new Store(openSqlite(':memory:'));
  store.migrate();
  const db = new ForecastDb(store.sql);
  return { store, db, service: new ForecastService(db, PAIR) };
}

describe('forecast settings', () => {
  it('are off by default and not written to storage while at their defaults (older code can still read the row)', () => {
    const s = structuredClone(DEFAULT_USER_SETTINGS);
    assert.equal(s.forecast.enabled, false);
    assert.equal(s.coins.autoAdd, true);
    const stored = storedSettings(s) as { forecast?: unknown; coins: Record<string, unknown> };
    assert.equal(stored.forecast, undefined);
    assert.equal(stored.coins.autoAdd, undefined);
  });

  it('validate windows, model keys and the toggles', () => {
    const ok = validateUserSettings({ ...storedSettings(DEFAULT_USER_SETTINGS), coins: { autoAdd: false }, forecast: { enabled: true, windowBars: { '15m': 20 }, disabled: ['ETHUSD|1h', 'ETHUSD|1h'] } });
    assert.ok(ok.ok);
    if (ok.ok) {
      assert.equal(ok.value.coins.autoAdd, false);
      assert.deepEqual(ok.value.forecast.windowBars, { '15m': 20 });
      assert.deepEqual(ok.value.forecast.disabled, ['ETHUSD|1h']);
    }
    for (const bad of [{ windowBars: { '15m': 0 } }, { windowBars: { '15m': 301 } }, { windowBars: { '2h': 10 } }, { disabled: ['ETHUSD'] }, { hideChoppy: 'yes' }]) {
      assert.equal(validateUserSettings({ forecast: bad }).ok, false, JSON.stringify(bad));
    }
  });
});

describe('forecast job', () => {
  const coin = ohlc(walk(4200, 11));
  const btc = ohlc(walk(4200, 5));
  const end = coin[3999]!.start + MIN15; // "now": candle 3999 has just closed

  it('loads history, replays crosses, measures runs and tests the model, then forecasts a new cross', async () => {
    const { service, db } = setup();
    const delta = fakeDelta({ SYNUSD: coin.slice(0, 4000), [BTC_SYMBOL]: btc.slice(0, 4000) });
    const watched = new Map([['SYNUSD', ['15m' as const]]]);
    const s = settings();
    for (let i = 0; i < 40; i++) await service.step(delta.client, watched, s, end, 10, 5);
    const row = db.series('SYNUSD', '15m')!;
    assert.ok(row.backfillDone, 'history loaded');
    assert.equal(row.firstStart, coin[0]!.start, 'down to the oldest candle Delta has');
    assert.ok(db.series(BTC_SYMBOL, '15m')?.backfillDone, 'BTC loaded for the market feature');
    const done = db.doneEvents('SYNUSD', '15m', 'up', 0.05).length + db.doneEvents('SYNUSD', '15m', 'down', 0.05).length;
    assert.ok(done > 40, `replayed runs ${done}`);
    const status = service.status(watched, s, end)[0]!;
    assert.equal(status.history, 1);
    assert.ok(status.replay > 0.99, `replay ${status.replay}`);
    assert.ok(status.confidence.up !== null || status.confidence.down !== null, 'a test finished');
    const calls = delta.calls;
    await service.step(delta.client, watched, s, end, 10, 5);
    assert.equal(delta.calls, calls, 'no more downloads once history is in');

    // A live cross after "now": the candles up to it arrive at the close, the forecast is made after the alert.
    const crosses = replayCrosses(coin, PAIR, 0.05).filter(c => c.index > 4000 && c.index < 4100);
    const c = crosses[0]!;
    const closeAt = coin[c.index]!.start + MIN15;
    db.putCandles(BTC_SYMBOL, '15m', btc.slice(3990, c.index + 1), closeAt); // BTC is kept current by its top-ups
    service.recordClose('SYNUSD', '15m', coin.slice(c.index - 149, c.index + 1), [{ candleStart: c.candleStart, direction: c.direction, close: c.close, hidden: false }], 0.05, null, closeAt);
    const notes = service.makeForecasts(s, closeAt);
    assert.equal(notes.length, 1);
    // Train/serve parity: the live cross's features are the ones a replay of the whole history gives it.
    const live = db.event(eventId('SYNUSD', '15m', c.candleStart, c.direction))!;
    const replayed = buildEvents('SYNUSD', '15m', coin.slice(0, c.index + 200), { marginPct: 0.05, periods: PAIR, btcCloseByStart: new Map(btc.map(b => [b.start, b.close])) }).find(e => e.candleStart === c.candleStart)!;
    for (const n of FEATURE_NAMES) {
      const a = live.features[n];
      const b = replayed.features[n];
      assert.ok(Number.isNaN(a) ? Number.isNaN(b) : Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b)), `${n}: live ${a}, replay ${b}`);
    }
    assert.ok(Number.isFinite(live.features.prev_run_mfe), 'the previous run is known at the live cross (it was always empty before)');
    // The panel's detail view shows the data behind the card.
    const d = service.detail('SYNUSD', '15m', watched, s, closeAt)!;
    assert.ok(d.history.done && d.history.btcReady);
    assert.equal(d.history.firstStart, coin[0]!.start);
    assert.equal(d.replay.done.up + d.replay.done.down, status.events.up + status.events.down);
    assert.ok(d.learned.up!.runs > 0 && d.learned.down!.runs > 0);
    assert.ok(d.learned.up!.maxRun.p25 <= d.learned.up!.maxRun.p50 && d.learned.up!.maxRun.p50 <= d.learned.up!.maxRun.p75);
    assert.ok(d.test.up.result !== null || d.test.down.result !== null);
    assert.equal(d.forecasts.length, 1);
    assert.equal(d.forecasts[0]!.candleStart, c.candleStart);
    assert.equal(d.forecasts[0]!.scoredAt, null, 'the run is still going');
    assert.ok(d.forecasts[0]!.maxRun !== null);
    assert.equal(d.recentRuns[0]!.candleStart, c.candleStart, 'newest run first');
    assert.equal(d.recentRuns[0]!.status, 'open');
    assert.equal(service.detail('NOPEUSD', '15m', watched, s, closeAt), null);
    assert.match(notes[0]!.html, /FORECAST/);
    assert.match(notes[0]!.html, /Confidence/);
    assert.equal(service.makeForecasts(s, closeAt).length, 0, 'one forecast per cross');

    // Later the run finishes: it is measured and the forecast scored; the daily file lists it. Runs of a long
    // timeframe that are not finished yet do not hold it up.
    for (let k = 0; k < 10; k++) {
      db.insertEvent({ ...db.doneEvents('SYNUSD', '15m', 'up', 0.05)[k]!, id: `LONG|4h|${k}|up`, symbol: 'LONGUSD', timeframe: '4h', labels: null, marginPct: 0.05, source: 'live', hidden: false, choppy: false, status: 'open', readyAt: coin[4199]!.start + 30 * DAY }, end);
    }
    const later = coin[4199]!.start + MIN15;
    db.putCandles('SYNUSD', '15m', coin.slice(c.index, 4200), later);
    await service.step(delta.client, watched, s, later, 0, 0);
    const scored = service.detail('SYNUSD', '15m', watched, s, later)!.forecasts[0]!;
    assert.ok(scored.scoredAt !== null && scored.actualMaxRun !== null && scored.inside !== null, 'the outcome shows once the run finished');
    const file = service.dailyCsv(closeAt, later + 1, 'Asia/Kolkata');
    assert.equal(file.rows, 1);
    assert.match(file.summary, /1 checked/);
    const lines = file.csv.trim().split('\r\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^alert_candle,symbol,timeframe,side/);
    assert.match(lines[1]!, /SYNUSD,15m,(bullish|bearish),confirmed/);
  });

  it('does nothing while Forecast is off', async () => {
    const { service, db } = setup();
    const delta = fakeDelta({ SYNUSD: coin });
    await service.step(delta.client, new Map([['SYNUSD', ['15m' as const]]]), settings({ enabled: false }), end, 10, 5);
    assert.equal(delta.calls, 0);
    assert.equal(db.allSeries().length, 0);
    assert.deepEqual(service.makeForecasts(settings({ enabled: false }), end), []);
  });

  it('a model switched off gets no forecast, and a hidden alert gets a stored forecast but no note', async () => {
    const { service } = setup();
    const delta = fakeDelta({ SYNUSD: coin.slice(0, 4000) });
    const watched = new Map([['SYNUSD', ['15m' as const]]]);
    for (let i = 0; i < 40; i++) await service.step(delta.client, watched, settings(), end, 10, 5);
    const [a, b] = replayCrosses(coin, PAIR, 0.05).filter(c => c.index > 4000 && c.index < 4190);
    const record = (c: typeof a, hidden: boolean): number => {
      const at = coin[c!.index]!.start + MIN15;
      service.recordClose('SYNUSD', '15m', coin.slice(c!.index - 149, c!.index + 1), [{ candleStart: c!.candleStart, direction: c!.direction, close: c!.close, hidden }], 0.05, null, at);
      return at;
    };
    const at1 = record(a, false);
    assert.deepEqual(service.makeForecasts(settings({ disabled: ['SYNUSD|15m'] }), at1), []);
    const at2 = record(b, true);
    const notes = service.makeForecasts(settings(), at2);
    assert.equal(notes.length, 1);
    assert.equal(notes[0]!.hidden, true, 'the engine sends no note for a hidden alert');
  });

  it('a coin watched again after a break loads only the missing gap and keeps its old history', async () => {
    const { service, db } = setup();
    const watched = new Map([['SYNUSD', ['15m' as const]]]);
    const first = fakeDelta({ SYNUSD: coin.slice(0, 2000) });
    const firstNow = coin[1999]!.start + MIN15;
    for (let i = 0; i < 10; i++) await service.step(first.client, watched, settings(), firstNow, 10, 1);
    assert.ok(db.series('SYNUSD', '15m')!.backfillDone);
    // Re-added much later: the next close arrives with only recent candles.
    const back = fakeDelta({ SYNUSD: coin.slice(0, 4000) });
    service.recordClose('SYNUSD', '15m', coin.slice(3850, 4000), [], 0.05, null, end);
    service.makeForecasts(settings(), end); // the close is stored in the forecast's own run
    assert.equal(db.series('SYNUSD', '15m')!.backfillDone, false);
    for (let i = 0; i < 10; i++) await service.step(back.client, watched, settings(), end, 10, 1);
    const row = db.series('SYNUSD', '15m')!;
    assert.ok(row.backfillDone);
    assert.equal(row.firstStart, coin[0]!.start, 'the old history counts again');
    assert.equal(db.candles('SYNUSD', '15m', coin[0]!.start, coin[3999]!.start).length, 4000, 'no gap left');
  });
});

describe('background work order', () => {
  // His panel on Dec 22: a newly listed coin (ANTBUSD 15m) had all its history but stayed at Replay 0% and Test 0%,
  // because another coin's year of history was still loading and every replay waited for all history to finish.
  const coin = ohlc(walk(6000, 11));
  const now = coin[5999]!.start + MIN15;
  const young = coin.slice(4500); // listed recently: about 15 days of 15m candles
  const watched = new Map([['NEWUSD', ['15m' as const]], ['OLDUSD', ['15m' as const]]]);

  it('replays and tests a model whose history is in while another coin is still loading', async () => {
    const { service, db } = setup();
    const delta = fakeDelta({ NEWUSD: young, OLDUSD: coin, [BTC_SYMBOL]: young });
    const s = settings();
    let replayedEarly = false;
    for (let i = 0; i < 12; i++) {
      await service.step(delta.client, watched, s, now, 4, 1);
      const old = db.series('OLDUSD', '15m');
      const fresh = service.status(watched, s, now).find(m => m.symbol === 'NEWUSD')!;
      if (old && !old.backfillDone && fresh.replay > 0) replayedEarly = true;
    }
    assert.ok(replayedEarly, 'NEWUSD replays while OLDUSD history is still loading');
    assert.ok(db.series('OLDUSD', '15m')!.backfillDone || db.series('OLDUSD', '15m')!.firstStart! < coin[3000]!.start, 'OLDUSD history still moves on');
  });

  it('keeps loading BTC for the market feature when the BTC model itself is switched off', async () => {
    const { service, db } = setup();
    const delta = fakeDelta({ NEWUSD: young, [BTC_SYMBOL]: young });
    const both = new Map([['NEWUSD', ['15m' as const]], [BTC_SYMBOL, ['15m' as const]]]);
    const s = settings({ disabled: ['BTCUSD|15m'] });
    for (let i = 0; i < 30; i++) await service.step(delta.client, both, s, now, 4, 1);
    assert.ok(db.series(BTC_SYMBOL, '15m')?.backfillDone, 'BTC history loaded');
    assert.equal(db.doneEvents(BTC_SYMBOL, '15m', 'up', 0.05).length + db.doneEvents(BTC_SYMBOL, '15m', 'down', 0.05).length, 0, 'the switched-off BTC model learns nothing');
    assert.ok(db.doneEvents('NEWUSD', '15m', 'up', 0.05).length > 0, 'NEWUSD learns');
  });

  it('still loads every history in the end', async () => {
    const { service, db } = setup();
    const delta = fakeDelta({ NEWUSD: young, OLDUSD: coin, [BTC_SYMBOL]: young });
    for (let i = 0; i < 60; i++) await service.step(delta.client, watched, settings(), now, 4, 1);
    assert.ok(db.series('OLDUSD', '15m')!.backfillDone);
    assert.equal(db.series('OLDUSD', '15m')!.firstStart, coin[0]!.start);
  });
});

describe('replay after an update (REPLAY_VERSION)', () => {
  it('replays every series once and refreshes stored runs in place: features and sideways flag', async () => {
    const coin = ohlc(walk(3000, 11));
    const btc = ohlc(walk(3000, 5));
    const end = coin[coin.length - 1]!.start + MIN15;
    const { service, db, store } = setup();
    const delta = fakeDelta({ SYNUSD: coin, [BTC_SYMBOL]: btc });
    const watched = new Map([['SYNUSD', ['15m' as const]]]);
    for (let i = 0; i < 40; i++) await service.step(delta.client, watched, settings(), end, 10, 5);
    assert.equal(db.replayVersion(), REPLAY_VERSION);
    const done = db.doneEvents('SYNUSD', '15m', 'up', 0.05);
    const e = done[done.length - 1]!;
    assert.ok(Number.isFinite(e.features.prev_run_mfe));
    const id = eventId(e.symbol, e.timeframe, e.candleStart, e.direction);
    // Make it look like a run stored by older code: the old flag and an empty previous-run feature.
    store.sql.run("UPDATE fc_event SET choppy = 1, features = json_set(features, '$[2]', NULL) WHERE id = ?", id);
    store.sql.run("UPDATE meta SET value = '1' WHERE key = 'fc_replay_version'");
    for (let i = 0; i < 40; i++) await service.step(delta.client, watched, settings(), end, 10, 5);
    const after = db.event(id)!;
    assert.equal(after.choppy, e.choppy, 'flag back to what the sideways rule says');
    assert.ok(Math.abs(after.features.prev_run_mfe - e.features.prev_run_mfe) < 1e-6, 'feature rebuilt');
    assert.equal(db.replayVersion(), REPLAY_VERSION);
    assert.equal(db.doneEvents('SYNUSD', '15m', 'up', 0.05).length, done.length, 'nothing deleted or doubled');
  });
});

describe('choppy label and forecast text', () => {
  it('reads the sideways box at the alert and keeps the old readings as information only', () => {
    const flat = ohlc(Array.from({ length: 200 }, (_, i) => 100 + Math.sin(i / 2) * 0.3));
    const trend = ohlc(Array.from({ length: 200 }, (_, i) => 100 * 1.003 ** i));
    const flatInfo = chopInfo(flat, '15m', PAIR, 0.05)!;
    assert.equal(flatInfo.choppy, false, 'a steady wave with no big candle is not a box (the old label said choppy)');
    assert.ok(flatInfo.chop > 50 && Number.isFinite(flatInfo.adx), 'the old readings are still there');
    assert.equal(chopInfo(trend, '15m', PAIR, 0.05)?.choppy, false);
    assert.equal(chopInfo(trend.slice(0, 30), '15m', PAIR, 0.05), null, 'too few candles: no label');
    // A big 1h candle (4 x 15m, +3%) and then four quiet hours inside it.
    const boxed = ohlc([...Array.from({ length: 140 }, (_, i) => 100 + Math.sin(i / 2) * 0.1), 100.8, 101.6, 102.4, 103.2, ...Array.from({ length: 16 }, (_, i) => 101.6 + Math.sin(i) * 0.3)]);
    const aligned = boxed.map((c, i) => ({ ...c, start: Date.UTC(2026, 0, 1) + i * MIN15 }));
    const info = chopInfo(aligned, '15m', PAIR, 0.05)!;
    assert.equal(info.choppy, true);
    assert.equal(info.box?.timeframe, '1h');
    assert.equal(info.box?.inside, 4);
  });

  it('adds the sideways line only to sideways alerts; others read exactly as before', () => {
    const base: AlertPayload = { type: 'confirmed', symbol: 'BTCUSD', timeframe: '15m', direction: 'up', candleStart: T0, close: 101.5, spreadPct: 0.081, marginPct: 0.05, realtimeAt: null, realtimeCancelled: false, ctx: null };
    const plain = renderAlert('abc', base, { timeZone: 'Asia/Kolkata', lateMs: 0 });
    assert.doesNotMatch(plain, /choppy|sideways|Market:/);
    const box = { timeframe: '1h', start: Date.UTC(2026, 0, 1, 7, 30), high: 103.2, low: 100.8, size: 3.1, inside: 3 };
    const chop = renderAlert('abc', { ...base, chop: { choppy: true, box, chop: 66, adx: 14, crosses50: 5 } }, { timeZone: 'Asia/Kolkata', lateMs: 0 });
    assert.match(chop, /⚠️ Market: sideways, inside the big 1h candle of 1 Jan 13:00 \(100\.8 to 103\.2\) for 3 candles/, 'clock time in the owner\'s time zone');
    assert.equal(chop.replace(/\n⚠️ Market: sideways[^\n]*/, ''), plain);
    assert.match(alertLine({ ...base, chop: { choppy: true, box, chop: 66, adx: 14, crosses50: 5 } }), /⚠️ choppy$/);
    // A reading stored before this rule (no box) still renders.
    assert.match(renderAlert('abc', { ...base, chop: { choppy: true, chop: 66, adx: 14, crosses50: 5 } }, { timeZone: 'UTC', lateMs: 0 }), /⚠️ Market: sideways$/m);
  });

  it('writes the forecast in short sections, signed in the cross direction, and quotes CSV fields', () => {
    const f = { maxRun: { p25: 0.4, p50: 0.9, p75: 1.6 }, windowMax: { p25: 0.2, p50: 0.5, p75: 0.9 }, windowClose: { p25: -0.2, p50: 0.1, p75: 0.4 }, runBars: { p25: 6, p50: 14, p75: 30 }, barsToPeak: 9, dipFirst: 0.3, reach1: 0.45, reach2: 0.2, ownEvents: 120, ownShare: 0.55, neighbours: 25 };
    const down = renderForecast({ symbol: 'ETHUSD', timeframe: '15m', direction: 'down', kind: 'confirmed', entry: 2500, forecast: f, windowBars: 16, capBars: 96, confidence: 'medium', chop: null });
    assert.match(down, /^🔮 <b>FORECAST<\/b> · <b>ETHUSD 15m<\/b> · 🔴 bearish\nEntry <b>2,500<\/b> · Confidence 🟡 <b>Medium<\/b>\n\n/);
    assert.match(down, /🎯 <b>Whole move<\/b> \(until the next bullish cross\)\nBest low: <b>−0\.90%<\/b> · range −0\.40% to −1\.60%/);
    assert.match(down, /Lasts: <b>about 3 h 30 min<\/b> · range 1 h 30 min to 7 h 30 min/);
    assert.match(down, /Peak after about 2 h 15 min · dip against first \+0\.30%/, 'a bearish dip goes up');
    assert.match(down, /⏱ <b>Next 4 h<\/b>\nBest: <b>−0\.50%<\/b> · close: <b>−0\.10%<\/b>/);
    assert.match(down, /Reach −1%: <b>45%<\/b> · reach −2%: <b>20%<\/b>/);
    assert.match(down, /From 25 similar of 120 past ETHUSD crosses, 45% from all coins\./);
    const long = renderForecast({ symbol: 'ETHUSD', timeframe: '15m', direction: 'up', kind: 'realtime', entry: 2500, forecast: { ...f, runBars: { p25: 50, p50: 96, p75: 96 }, ownShare: 0 }, windowBars: 16, capBars: 96, confidence: 'high', chop: { choppy: true, chop: 60, adx: 15, crosses50: 2 } });
    assert.match(long, /· ⚡ realtime \(candle still open\)/);
    assert.match(long, /Lasts: <b>over 24 h<\/b> · range 12 h 30 min to over 24 h/, 'runs at the cap are lower bounds');
    assert.match(long, /🌊 Market: ⚠️ <b>sideways<\/b>/);
    assert.match(long, /From all coins \(ETHUSD has only 120 past crosses on this side\)/);
    assert.equal(csvField('a,b'), '"a,b"');
    assert.equal(csvField('say "hi"'), '"say ""hi"""');
    assert.equal(csvField(Number.NaN), '');
    assert.equal(csvField('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`, 'a formula is never run by a spreadsheet');
    assert.equal(csvField(-0.5), '-0.5', 'numbers stay numbers');
  });

  it('the daily report gets the forecast line only when there is one', () => {
    const st = { runtime: 'Cloudflare', version: '1', role: 'active', feed: { wanted: 0 }, coins: { active: 1, paused: 0, removed: 0 }, settings: DEFAULT_USER_SETTINGS, problems: [] } as unknown as Parameters<typeof renderDailyReport>[0];
    const without = renderDailyReport(st, {}, DAY, T0);
    assert.doesNotMatch(without, /Forecast/);
    assert.match(renderDailyReport(st, {}, DAY, T0, '🔮 Forecasts: 3 checked'), /🔮 Forecasts: 3 checked/);
  });
});

describe('outbox replies', () => {
  class Recorder implements Sender {
    sent: { html: string; replyTo?: number; file?: string }[] = [];
    private id = 500;
    async sendMessage(_chat: string, html: string, options: { replyTo?: number } = {}): Promise<TelegramResult> {
      this.sent.push({ html, ...(options.replyTo !== undefined ? { replyTo: options.replyTo } : {}) });
      return { ok: true, messageId: this.id++ };
    }
    async sendDocument(_chat: string, filename: string, _content: string, options: { caption?: string; replyTo?: number } = {}): Promise<TelegramResult> {
      this.sent.push({ html: options.caption ?? '', file: filename, ...(options.replyTo !== undefined ? { replyTo: options.replyTo } : {}) });
      return { ok: true, messageId: this.id++ };
    }
  }
  const NOW = Date.UTC(2026, 9, 19, 10, 15, 3);
  const alert: AlertPayload = { type: 'confirmed', symbol: 'BTCUSD', timeframe: '15m', direction: 'up', candleStart: NOW - 3000 - MIN15, close: 1, spreadPct: 0.1, marginPct: 0.05, realtimeAt: null, realtimeCancelled: false, ctx: null };
  const put = (store: Store, id: string, p: MessagePayload, status: 'pending' | 'suppressed' = 'pending'): void => {
    store.enqueue({ id, kind: p.type === 'note' ? 'note' : 'alert', payload: JSON.stringify(p), eventAt: NOW - 3000, status }, NOW - 3000);
  };
  const run = (store: Store, sender: Sender, now = NOW) => deliver({ store, sender, chatId: '1', now, timeZone: 'Asia/Kolkata', maxSends: 40 });

  it('sends a forecast as a reply to its alert, after the alert', async () => {
    const store = new Store(openSqlite(':memory:'));
    store.migrate();
    const r = new Recorder();
    put(store, 'a1', alert);
    put(store, 'note:forecast:a1', { type: 'note', html: 'forecast', replyTo: 'a1' });
    await run(store, r);
    assert.equal(r.sent.length, 2);
    assert.match(r.sent[0]!.html, /CONFIRMED/);
    assert.deepEqual(r.sent[1], { html: 'forecast', replyTo: 500 });
  });

  it('waits while its alert is still pending, and is dropped when the alert was held back', async () => {
    const store = new Store(openSqlite(':memory:'));
    store.migrate();
    const r = new Recorder();
    put(store, 'a1', alert);
    store.retryLater(['a1'], NOW + 60_000, 'test: not due yet');
    put(store, 'note:forecast:a1', { type: 'note', html: 'forecast', replyTo: 'a1' });
    await run(store, r);
    assert.equal(r.sent.length, 0, 'the forecast does not go before its alert');
    put(store, 'a2', { ...alert, symbol: 'ETHUSD' }, 'suppressed');
    put(store, 'note:forecast:a2', { type: 'note', html: 'forecast 2', replyTo: 'a2' });
    await run(store, r, NOW + 61_000);
    assert.equal(r.sent.length, 2);
    assert.match(r.sent[0]!.html, /CONFIRMED/);
    assert.deepEqual(r.sent[1], { html: 'forecast', replyTo: 500 });
    assert.equal(store.messageRef('note:forecast:a2')?.status, 'suppressed');
  });

  it('drops a reply whose message was never queued', async () => {
    const store = new Store(openSqlite(':memory:'));
    store.migrate();
    const r = new Recorder();
    put(store, 'note:forecast:gone', { type: 'note', html: 'forecast', replyTo: 'gone' });
    await run(store, r);
    assert.equal(r.sent.length, 0);
    assert.equal(store.messageRef('note:forecast:gone')?.status, 'suppressed');
  });

  it('sends the daily file as a document replying to the report', async () => {
    const store = new Store(openSqlite(':memory:'));
    store.migrate();
    const r = new Recorder();
    put(store, 'note:daily:2026-10-19', { type: 'note', html: 'report' });
    put(store, 'note:daily-forecasts:2026-10-19', { type: 'note', html: 'file', replyTo: 'note:daily:2026-10-19', document: { filename: 'forecasts.csv', content: 'a,b\r\n', mimeType: 'text/csv' } });
    await run(store, r);
    assert.deepEqual(r.sent, [{ html: 'report' }, { html: 'file', file: 'forecasts.csv', replyTo: 500 }]);
  });
});
