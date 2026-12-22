import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../core/domain/candles.ts';
import { evaluateConfirmed, type SignalState } from '../core/domain/signal.ts';
import { DEFAULT_MODEL, FEATURE_NAMES, type Features } from '../core/forecast/config.ts';
import { buildEvents, type ForecastEvent } from '../core/forecast/dataset.ts';
import { confidenceOf, pinball, walkForward } from '../core/forecast/evaluate.ts';
import { contiguousSegments, labelCross, replayCrosses } from '../core/forecast/events.ts';
import { featuresAt, higherTimeframeSide, isChoppy, seriesIndicators } from '../core/forecast/features.ts';
import { adx, atr, choppiness, efficiencyRatio, percentRank, rsi } from '../core/forecast/indicators.ts';
import { forecast, neighbourWeights, weightedQuantile, type LabeledEvent } from '../core/forecast/model.ts';
import { loadDeltaFixtures } from './helpers.ts';

const PAIR = { fast: 9, slow: 15 };
const MIN15 = 15 * 60_000;
const T0 = Date.UTC(2026, 0, 1);

/** OHLC candles from closes, with a fixed range around each close. */
function ohlc(closes: readonly number[], rangePct = 0.2, interval = MIN15): Candle[] {
  return closes.map((close, i) => {
    const open = i ? closes[i - 1]! : close;
    const pad = (close * rangePct) / 100;
    return { start: T0 + i * interval, open, high: Math.max(open, close) + pad, low: Math.min(open, close) - pad, close, volume: 100 + (i % 7) };
  });
}

/** Seeded pseudo-random walk with trending and sideways stretches. */
function walk(n: number, seed = 7): number[] {
  let s = seed;
  const rnd = (): number => (s = (s * 16807) % 2147483647) / 2147483647 - 0.5;
  const out = [100];
  for (let i = 1; i < n; i++) {
    const drift = Math.sin(i / 90) * 0.04;
    out.push(out[i - 1]! * (1 + (drift + rnd() * 0.8) / 100));
  }
  return out;
}

describe('forecast indicators', () => {
  it('ATR matches the worked gap example (previous ATR 2, TR 4 -> 2.1429)', () => {
    // 14 candles with TR 2 seed the ATR at 2, then a gap candle: prior close 100, high 104, low 102, close 103.
    const candles: Candle[] = [{ start: 0, open: 100, high: 101, low: 99, close: 100, volume: 1 }];
    for (let i = 1; i <= 14; i++) candles.push({ start: i, open: 100, high: 101, low: 99, close: 100, volume: 1 });
    candles.push({ start: 15, open: 103, high: 104, low: 102, close: 103, volume: 1 });
    const a = atr(candles, 14);
    assert.equal(a[14], 2);
    assert.ok(Math.abs(a[15]! - 30 / 14) < 1e-12);
    assert.ok(Math.abs((a[15]! / 103) * 100 - 2.08) < 0.005);
    assert.ok(Number.isNaN(a[13]!));
  });

  it('RSI is 100 for gains only, 0 for losses only and 50 when flat', () => {
    const up = Array.from({ length: 30 }, (_, i) => 100 + i);
    const down = Array.from({ length: 30 }, (_, i) => 100 - i);
    const flat = Array.from({ length: 30 }, () => 100);
    assert.equal(rsi(up, 14)[29], 100);
    assert.equal(rsi(down, 14)[29], 0);
    assert.equal(rsi(flat, 14)[29], 50);
  });

  it('Choppiness and efficiency ratio separate a trend from a zigzag', () => {
    const trend = ohlc(Array.from({ length: 60 }, (_, i) => 100 + i), 0.05);
    const zigzag = ohlc(Array.from({ length: 60 }, (_, i) => (i % 2 ? 101 : 99)), 0.05);
    assert.ok(choppiness(trend, 14)[59]! < 38.2);
    assert.ok(choppiness(zigzag, 14)[59]! > 61.8);
    assert.ok(efficiencyRatio(trend.map(c => c.close), 20)[59]! > 0.99);
    assert.ok(efficiencyRatio(zigzag.map(c => c.close), 20)[59]! < 0.05);
  });

  it('ADX is high in a steady trend and DI agrees with its direction', () => {
    const trend = ohlc(Array.from({ length: 80 }, (_, i) => 100 + i), 0.05);
    const a = adx(trend, 14);
    assert.ok(a.adx[79]! > 50);
    assert.ok(a.plusDi[79]! > a.minusDi[79]!);
    assert.ok(Number.isNaN(a.adx[26]!) && Number.isFinite(a.adx[27]!));
  });

  it('percentRank counts values at or below the current one', () => {
    const v = Array.from({ length: 40 }, (_, i) => i);
    assert.equal(percentRank(v, 20)[39], 100);
    assert.ok(Number.isNaN(percentRank(v, 100)[10]!));
  });

  it('no look-ahead: features of a cross do not change when later candles are appended', () => {
    const closes = walk(900);
    const full = ohlc(closes);
    const crosses = replayCrosses(full, PAIR, 0.05).filter(c => c.index > 300 && c.index < 700);
    assert.ok(crosses.length > 3);
    const c = crosses[0]!;
    const ctx = { crossIndices: crosses.map(x => x.index), prevRunMfe: Number.NaN, btcRet20: Number.NaN };
    const a = featuresAt(seriesIndicators(full), c.index, c.direction, ctx);
    const b = featuresAt(seriesIndicators(full.slice(0, c.index + 1)), c.index, c.direction, ctx);
    for (const name of FEATURE_NAMES) assert.ok(Object.is(a[name], b[name]) || Math.abs(a[name] - b[name]) < 1e-9, name);
  });

  it('higher-timeframe side only uses completed higher candles', () => {
    const candles = ohlc(Array.from({ length: 200 }, (_, i) => 100 + i * 0.1));
    const side = higherTimeframeSide(candles, 4);
    assert.equal(side[199], 1);
    const cut = higherTimeframeSide(candles.slice(0, 150), 4);
    assert.deepEqual(cut, side.slice(0, 150));
  });
});

describe('forecast replay and labels', () => {
  it('replay finds the same crosses the live engine reports candle by candle (golden Delta fixtures)', () => {
    for (const fx of loadDeltaFixtures()) {
      const replay = replayCrosses(fx.candles, PAIR, 0.05).map(c => `${c.candleStart}|${c.direction}`);
      // Live: one rebuild on the first 500 candles (nothing reported), then one closed candle at a time with prior.
      const live: string[] = [];
      let state: SignalState | null = evaluateConfirmed(fx.candles.slice(0, 500), PAIR, 0.05, null, Number.POSITIVE_INFINITY).state;
      for (let i = 500; i < fx.candles.length; i++) {
        const window = fx.candles.slice(Math.max(0, i - 149), i + 1);
        const r = evaluateConfirmed(window, PAIR, 0.05, state, Number.NEGATIVE_INFINITY);
        for (const c of r.crosses) live.push(`${c.candleStart}|${c.direction}`);
        state = r.state;
      }
      const replayAfter = replay.filter(k => Number(k.split('|')[0]) >= fx.candles[500]!.start);
      assert.deepEqual(live, replayAfter, `${fx.symbol} ${fx.timeframe}`);
    }
  });

  it('labels a bullish run up to the opposite cross with its dip, window and duration', () => {
    const c = (close: number, high: number, low: number, i: number): Candle => ({ start: i, open: close, high, low, close, volume: 1 });
    const candles = [c(100, 100, 100, 0), c(99.5, 100.2, 99, 1), c(101, 101.5, 100.5, 2), c(102, 103, 101.8, 3), c(100.5, 102, 100, 4), c(100, 100.4, 99.6, 5)];
    const l = labelCross(candles, { index: 0, direction: 'up' }, 4, { windowBars: 2, capBars: 10 })!;
    assert.ok(Math.abs(l.mfePct - 3) < 1e-9);
    assert.equal(l.barsToPeak, 3);
    assert.ok(Math.abs(l.maePct - 1) < 1e-9);
    assert.ok(Math.abs(l.exitPct - 0.5) < 1e-9);
    assert.equal(l.runBars, 4);
    assert.equal(l.runCapped, false);
    assert.ok(Math.abs(l.windowMaxPct - 1.5) < 1e-9);
    assert.ok(Math.abs(l.windowClosePct - 1) < 1e-9);
    assert.equal(l.completeAtStart, 4);
  });

  it('mirrors labels for a bearish cross, caps long runs and waits for missing candles', () => {
    const candles = Array.from({ length: 8 }, (_, i): Candle => ({ start: i, open: 100 - i, high: 100 - i + 0.5, low: 100 - i - 0.5, close: 100 - i, volume: 1 }));
    const l = labelCross(candles, { index: 0, direction: 'down' }, null, { windowBars: 3, capBars: 5 })!;
    assert.ok(Math.abs(l.mfePct - 5.5) < 1e-9);
    assert.equal(l.runCapped, true);
    assert.equal(l.runBars, 5);
    assert.ok(Math.abs(l.windowClosePct - 3) < 1e-9);
    assert.equal(labelCross(candles, { index: 4, direction: 'down' }, null, { windowBars: 3, capBars: 5 }), null);
  });

  it('splits history at gaps and drops duplicates', () => {
    const k = (start: number): Candle => ({ start, open: 1, high: 1, low: 1, close: 1, volume: 1 });
    const segs = contiguousSegments([k(0), k(60_000), k(60_000), k(180_000), k(240_000)], 60_000);
    assert.deepEqual(segs.map(s => s.map(c => c.start)), [[0, 60_000], [180_000, 240_000]]);
  });
});

describe('forecast model', () => {
  const feats = (atrPct: number, chop: number): Features => {
    const f = Object.fromEntries(FEATURE_NAMES.map(n => [n, 0])) as Features;
    f.atr_pct = atrPct;
    f.chop_14 = chop;
    f.spread_atr = 0.5;
    return f;
  };
  const ev = (i: number, chop: number, mfe: number): LabeledEvent => ({
    symbol: 'AAAUSD',
    timeframe: '15m',
    direction: 'up',
    candleStart: T0 + i * MIN15,
    entry: 100,
    features: feats(1, chop),
    labels: { mfePct: mfe, maePct: 0.2, exitPct: mfe / 2, runBars: 10, runCapped: false, barsToPeak: 5, windowMaxPct: mfe / 2, windowClosePct: 0.1, completeAtStart: T0 + (i + 10) * MIN15 }
  });

  it('weights sum to 1 and favour the nearest examples', () => {
    const history = Array.from({ length: 100 }, (_, i) => ev(i, i < 50 ? 30 : 70, 1));
    const { weights, k } = neighbourWeights(history, feats(1, 30), T0 + 100 * MIN15, DEFAULT_MODEL);
    assert.equal(k, 15);
    assert.ok(Math.abs(weights.reduce((a, b) => a + b, 0) - 1) < 1e-12);
    const near = weights.slice(0, 50).reduce((a, b) => a + b, 0);
    assert.ok(near > 0.7, `near share ${near}`);
  });

  it('weighted quantile returns the first value whose cumulative weight reaches q', () => {
    assert.equal(weightedQuantile([3, 1, 2], [1, 1, 1], 0.5), 2);
    assert.equal(weightedQuantile([1, 2, 10], [0.1, 0.1, 0.8], 0.5), 10);
  });

  it('forecasts from similar crosses and rescales by today\'s ATR', () => {
    // Trending crosses (chop 30) ran 3 ATR, choppy ones (chop 70) ran 0.5 ATR.
    const history = Array.from({ length: 200 }, (_, i) => ev(i, i % 2 ? 30 : 70, i % 2 ? 3 : 0.5));
    const now = T0 + 300 * MIN15;
    const trending = forecast(history, [], feats(1, 30), now)!;
    const choppy = forecast(history, [], feats(1, 70), now)!;
    assert.ok(trending.maxRun.p50 > choppy.maxRun.p50);
    assert.ok(trending.reach1 > choppy.reach1);
    const doubled = forecast(history, [], feats(2, 30), now)!;
    assert.ok(Math.abs(doubled.maxRun.p50 - 2 * trending.maxRun.p50) < 1e-9);
    assert.ok(trending.ownShare > 0.6 && trending.ownShare < 0.7);
  });

  it('uses only the pooled model below the minimum own history', () => {
    const own = Array.from({ length: 10 }, (_, i) => ev(i, 30, 9));
    const pooled = Array.from({ length: 100 }, (_, i) => ({ ...ev(i, 30, 1), symbol: 'BBBUSD' }));
    const f = forecast(own, pooled, feats(1, 30), T0 + 200 * MIN15)!;
    assert.equal(f.ownShare, 0);
    assert.equal(f.maxRun.p50, 1);
    assert.equal(forecast([], [], feats(1, 30), T0), null);
  });

  it('labels choppy markets with the default rules', () => {
    assert.equal(isChoppy({ chop_14: 65, crosses_50: 0, adx_14: 30 }), true);
    assert.equal(isChoppy({ chop_14: 40, crosses_50: 4, adx_14: 30 }), true);
    assert.equal(isChoppy({ chop_14: 40, crosses_50: 1, adx_14: 15 }), true);
    assert.equal(isChoppy({ chop_14: 40, crosses_50: 1, adx_14: 30 }), false);
  });
});

describe('forecast evaluation', () => {
  it('pinball loss penalises misses by the quantile', () => {
    assert.equal(pinball(2, 1, 0.75), 0.75);
    assert.equal(pinball(0, 1, 0.75), 0.25);
  });

  it('confidence levels follow the agreed bars', () => {
    assert.equal(confidenceOf({ events: 150, tested: 40, improvement: 0.08, coverage: 0.5 }), 'high');
    assert.equal(confidenceOf({ events: 150, tested: 40, improvement: 0.08, coverage: 0.7 }), 'medium');
    assert.equal(confidenceOf({ events: 60, tested: 15, improvement: 0.2, coverage: 0.5 }), 'low');
    assert.equal(confidenceOf({ events: 150, tested: 40, improvement: -0.01, coverage: 0.5 }), 'low');
  });

  it('end to end on a synthetic coin: events build, walk-forward runs without look-ahead', () => {
    const candles = ohlc(walk(6000, 11));
    const events: ForecastEvent[] = buildEvents('SYNUSD', '15m', candles, { marginPct: 0.05, periods: PAIR });
    assert.ok(events.length > 50, `events ${events.length}`);
    for (const e of events) for (const n of ['atr_pct', 'chop_14', 'spread_atr'] as const) assert.ok(Number.isFinite(e.features[n]), n);
    const r = walkForward(events, [], 'up');
    assert.ok(r.tested > 0);
    assert.ok(Number.isFinite(r.modelLoss) && Number.isFinite(r.baselineLoss));
    assert.ok(r.coverage >= 0 && r.coverage <= 1);
  });
});
