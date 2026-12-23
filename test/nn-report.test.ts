// Owner-approved 2026-12-23 ("Build both"): the forecast reply names the model that made it, and the daily report
// compares the neural network with the plain forecast on the same finished crosses, whether or not the switch is on.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_SETTINGS, type UserSettings } from '../core/config/settings.ts';
import type { Candle } from '../core/domain/candles.ts';
import type { DeltaClient } from '../core/exchange/delta.ts';
import { ForecastDb, eventId } from '../core/forecast/db.ts';
import { replayCrosses } from '../core/forecast/events.ts';
import type { Forecast } from '../core/forecast/model.ts';
import { NN_INPUTS, initNet, seeded, type NnModel } from '../core/forecast/nn.ts';
import { renderForecast } from '../core/forecast/render.ts';
import { BTC_SYMBOL, ForecastService } from '../core/forecast/service.ts';
import { Store } from '../core/store/store.ts';
import { openSqlite } from '../runtimes/docker/sqlite.ts';

const PAIR = { fast: 9, slow: 15 };
const MIN15 = 15 * 60_000;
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

function fakeDelta(series: Record<string, Candle[]>): DeltaClient {
  return {
    candles: async (symbol: string, _tf: string, count: number, nowMs: number) => {
      const from = nowMs - (count + 2) * MIN15;
      return { ok: true, value: (series[symbol] ?? []).filter(c => c.start >= from && c.start <= nowMs), serverNow: nowMs, serverClock: false };
    }
  } as unknown as DeltaClient;
}

const settings = (neural: boolean): UserSettings => ({ ...structuredClone(DEFAULT_USER_SETTINGS), forecast: { ...DEFAULT_USER_SETTINGS.forecast, enabled: true, neural } });

function network(): NnModel {
  const rand = seeded(3);
  return { version: 1, scaler: { median: new Array(NN_INPUTS).fill(0), iqr: new Array(NN_INPUTS).fill(1) }, nets: [initNet(NN_INPUTS, rand)] };
}

/** History loaded and replayed, a network stored for 15m, then one live cross forecast and later scored. */
async function run(neural: boolean): Promise<{ html: string; forecast: Forecast; summary: string; csv: string }> {
  const coin = ohlc(walk(4200, 11));
  const btc = ohlc(walk(4200, 5));
  const end = coin[3999]!.start + MIN15;
  const store = new Store(openSqlite(':memory:'));
  store.migrate();
  const db = new ForecastDb(store.sql);
  const service = new ForecastService(db, PAIR);
  const delta = fakeDelta({ SYNUSD: coin.slice(0, 4000), [BTC_SYMBOL]: btc.slice(0, 4000) });
  const watched = new Map([['SYNUSD', ['15m' as const]]]);
  const s = settings(neural);
  for (let i = 0; i < 40; i++) await service.step(delta, watched, s, end, 10, 5);
  const stored = service.applyNeural(
    { timeframe: '15m', margin: 0.05, trainedAt: end, blend: 1, metrics: { events: 900, tested: 400, months: 3, gain: 0.05, coverage: 0.5, rank: 0.3 }, model: network() },
    0.05,
    end
  );
  assert.ok(stored.ok);

  const c = replayCrosses(coin, PAIR, 0.05).filter(x => x.index > 4000 && x.index < 4100)[0]!;
  const closeAt = coin[c.index]!.start + MIN15;
  db.putCandles(BTC_SYMBOL, '15m', btc.slice(3990, c.index + 1), closeAt);
  service.recordClose('SYNUSD', '15m', coin.slice(c.index - 149, c.index + 1), [{ candleStart: c.candleStart, direction: c.direction, close: c.close, hidden: false }], 0.05, null, closeAt);
  const notes = service.makeForecasts(s, closeAt);
  assert.equal(notes.length, 1);
  const body = JSON.parse(db.forecastOf(eventId('SYNUSD', '15m', c.candleStart, c.direction))!.body) as { forecast: Forecast };

  const later = coin[4199]!.start + MIN15;
  db.putCandles('SYNUSD', '15m', coin.slice(c.index, 4200), later);
  await service.step(delta, watched, s, later, 0, 0);
  const file = service.dailyCsv(closeAt, later + 1, 'Asia/Kolkata');
  assert.equal(file.rows, 1);
  return { html: notes[0]!.html, forecast: body.forecast, summary: file.summary, csv: file.csv };
}

describe('model line and network comparison', () => {
  it('switch off: the plain forecast is sent, the network is kept beside it, and the report compares the two', async () => {
    const r = await run(false);
    assert.match(r.html, /🧠 Model: nearest neighbours \(default setting\)/);
    assert.doesNotMatch(r.html, /neural network/);
    assert.deepEqual(r.forecast.model, { tuned: false, neural: null });
    assert.equal(r.forecast.shadow?.neural, true, 'the network was run in the background');
    assert.match(r.summary, /network vs plain on 1: average error \d+\.\d\d vs \d+\.\d\d \(network \d+\.\d% (better|worse)\)/);
    const [head, row] = r.csv.trim().split('\r\n');
    assert.match(head!, /,model,other_model,other_max_run_likely$/);
    assert.match(row!, /,nearest-neighbour,network,[-\d.]+$/);
  });

  it('switch on: the network forecast is sent and named, and the plain forecast is kept for the comparison', async () => {
    const r = await run(true);
    assert.match(r.html, /🧠 Model: neural network on nearest neighbours \(default setting\), 100% of its correction/);
    assert.deepEqual(r.forecast.model, { tuned: false, neural: 1 });
    assert.equal(r.forecast.shadow?.neural, false);
    assert.match(r.summary, /network vs plain on 1/);
    assert.match(r.csv.trim().split('\r\n')[1]!, /,network,nearest-neighbour,[-\d.]+$/);
  });

  it('a stored forecast from before this change still renders and adds no model line', () => {
    const f = { maxRun: { p25: 0.5, p50: 1, p75: 2 }, windowMax: { p25: 0.4, p50: 0.8, p75: 1.2 }, windowClose: { p25: -0.2, p50: 0.3, p75: 0.8 }, runBars: { p25: 4, p50: 9, p75: 20 }, barsToPeak: 6, dipFirst: 0.3, reach1: 0.5, reach2: 0.2, ownEvents: 120, ownShare: 1, neighbours: 20 };
    const html = renderForecast({ symbol: 'ETHUSD', timeframe: '15m', direction: 'up', kind: 'confirmed', entry: 2500, forecast: f, windowBars: 16, capBars: 96, confidence: 'medium', chop: null });
    assert.doesNotMatch(html, /Model:/);
  });
});
