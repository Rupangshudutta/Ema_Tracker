// The forecast model: weighted nearest neighbours over a coin's own past crosses, with a pooled all-coins model as
// a safety net. "Training" is keeping completed events; a forecast is read off what the most similar ones did.
// Moves are learned in ATR units (move / atr_pct) and scaled back with today's atr_pct, so quiet and wild periods
// (and different coins in the pooled model) share one history.
import { DEFAULT_MODEL, type FeatureName, type Features, type ModelConfig } from './config.ts';
import type { ForecastEvent } from './dataset.ts';
import type { EventLabels } from './events.ts';

export type LabeledEvent = ForecastEvent & { labels: EventLabels };

export interface Range {
  p25: number;
  p50: number;
  p75: number;
}

export interface Forecast {
  /** Max run in the cross direction before the opposite cross, percent. */
  maxRun: Range;
  /** Max move within the fixed window, percent. */
  windowMax: Range;
  /** Close at the end of the fixed window, percent, positive = in the cross direction. */
  windowClose: Range;
  /** How long the move lasts, in bars; values at the cap are lower bounds. */
  runBars: Range;
  barsToPeak: number;
  /** Typical move against the cross before the peak, percent. */
  dipFirst: number;
  /** Chance the max run reaches +1% and +2%. */
  reach1: number;
  reach2: number;
  /** Completed events of this coin and side that were available. */
  ownEvents: number;
  /** Share of the forecast that came from the coin's own history (0 = pooled only). */
  ownShare: number;
  /** Neighbours used from the coin's own history (newest first by weight). */
  neighbours: number;
}

export interface Scaler {
  median: Record<string, number>;
  iqr: Record<string, number>;
}

function quantileSorted(sorted: readonly number[], q: number): number {
  if (!sorted.length) return Number.NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** Median and interquartile range of each feature over the history (finite values only). */
export function fitScaler(events: readonly { features: Features }[], features: readonly FeatureName[]): Scaler {
  const s: Scaler = { median: {}, iqr: {} };
  for (const name of features) {
    const v = events.map(e => e.features[name]).filter(Number.isFinite).sort((a, b) => a - b);
    s.median[name] = quantileSorted(v, 0.5);
    s.iqr[name] = quantileSorted(v, 0.75) - quantileSorted(v, 0.25);
  }
  return s;
}

/** Scaled value clipped to +-5; missing values and zero-IQR features count as neutral (0). */
function scaled(s: Scaler, name: string, v: number): number {
  const iqr = s.iqr[name]!;
  if (!Number.isFinite(v) || !Number.isFinite(iqr) || iqr <= 0) return 0;
  return Math.max(-5, Math.min(5, (v - s.median[name]!) / iqr));
}

/** Mean absolute difference over the active features, after scaling. */
export function distance(s: Scaler, features: readonly FeatureName[], a: Features, b: Features): number {
  if (!features.length) return 0;
  let sum = 0;
  for (const name of features) sum += Math.abs(scaled(s, name, a[name]) - scaled(s, name, b[name]));
  return sum / features.length;
}

/**
 * Example weights: every example gets 0.5/N and each of the k nearest gets another 0.5/k (the Forecast v4 blend),
 * then each is multiplied by a recency factor (halves every halfLifeDays) and the total is normalised to 1.
 */
export function neighbourWeights(history: readonly LabeledEvent[], x: Features, nowMs: number, cfg: ModelConfig): { weights: number[]; k: number } {
  const n = history.length;
  if (!n) return { weights: [], k: 0 };
  const k = Math.min(n, Math.max(cfg.kMin, Math.min(cfg.kMax, Math.round(Math.sqrt(n)))));
  const s = fitScaler(history, cfg.features);
  const order = history.map((e, i) => ({ i, d: distance(s, cfg.features, x, e.features), t: e.candleStart })).sort((a, b) => a.d - b.d || b.t - a.t);
  const w = new Array<number>(n).fill(0.5 / n);
  for (let r = 0; r < k; r++) w[order[r]!.i]! += 0.5 / k;
  const dayMs = 86_400_000;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const ageDays = Math.max(0, (nowMs - history[i]!.candleStart) / dayMs);
    w[i] = w[i]! * 0.5 ** (ageDays / cfg.halfLifeDays);
    total += w[i]!;
  }
  return { weights: w.map(v => v / total), k };
}

/** Weighted quantile: the first value whose cumulative weight reaches q. */
export function weightedQuantile(values: readonly number[], weights: readonly number[], q: number): number {
  const idx = values.map((_, i) => i).filter(i => Number.isFinite(values[i]!) && weights[i]! > 0).sort((a, b) => values[a]! - values[b]!);
  if (!idx.length) return Number.NaN;
  const total = idx.reduce((s, i) => s + weights[i]!, 0);
  let acc = 0;
  for (const i of idx) {
    acc += weights[i]! / total;
    if (acc >= q - 1e-12) return values[i]!;
  }
  return values[idx[idx.length - 1]!]!;
}

interface Sample {
  e: LabeledEvent;
  w: number;
}

function combine(own: readonly LabeledEvent[], pooled: readonly LabeledEvent[], x: Features, nowMs: number, cfg: ModelConfig): { samples: Sample[]; ownShare: number; k: number } {
  const ownShare = own.length < cfg.minOwnEvents ? 0 : own.length / (own.length + cfg.poolPrior);
  const samples: Sample[] = [];
  let k = 0;
  if (ownShare > 0) {
    const r = neighbourWeights(own, x, nowMs, cfg);
    k = r.k;
    own.forEach((e, i) => samples.push({ e, w: r.weights[i]! * ownShare }));
  }
  if (ownShare < 1 && pooled.length) {
    const r = neighbourWeights(pooled, x, nowMs, cfg);
    pooled.forEach((e, i) => samples.push({ e, w: r.weights[i]! * (1 - ownShare) }));
  }
  return { samples, ownShare, k };
}

/**
 * Forecast for a new cross with features `x`. `own` = completed events of this coin, timeframe and side; `pooled` =
 * completed events of all coins on this timeframe and side. Returns null when there is no history at all.
 */
export function forecast(own: readonly LabeledEvent[], pooled: readonly LabeledEvent[], x: Features, nowMs: number, cfg: ModelConfig = DEFAULT_MODEL): Forecast | null {
  const { samples, ownShare, k } = combine(own, pooled, x, nowMs, cfg);
  if (!samples.length) return null;
  const atrNow = x.atr_pct;
  const w = samples.map(s => s.w);
  const inAtr = (pick: (l: EventLabels) => number): number[] => samples.map(s => (pick(s.e.labels) / s.e.features.atr_pct) * atrNow);
  const range = (values: number[]): Range => ({ p25: weightedQuantile(values, w, 0.25), p50: weightedQuantile(values, w, 0.5), p75: weightedQuantile(values, w, 0.75) });
  const maxRun = inAtr(l => l.mfePct);
  const reach = (level: number): number => samples.reduce((acc, s, i) => acc + (maxRun[i]! >= level ? s.w : 0), 0) / w.reduce((a, b) => a + b, 0);
  return {
    maxRun: range(maxRun),
    windowMax: range(inAtr(l => l.windowMaxPct)),
    windowClose: range(inAtr(l => l.windowClosePct)),
    runBars: range(samples.map(s => s.e.labels.runBars)),
    barsToPeak: weightedQuantile(samples.map(s => s.e.labels.barsToPeak), w, 0.5),
    dipFirst: weightedQuantile(inAtr(l => l.maePct), w, 0.5),
    reach1: reach(1),
    reach2: reach(2),
    ownEvents: own.length,
    ownShare,
    neighbours: k
  };
}

/** The coin's plain baseline: its unconditional percentiles of the max run (equal weights, raw percent). */
export function baselineMaxRun(own: readonly LabeledEvent[]): Range {
  const v = own.map(e => e.labels.mfePct);
  const w = v.map(() => 1);
  return { p25: weightedQuantile(v, w, 0.25), p50: weightedQuantile(v, w, 0.5), p75: weightedQuantile(v, w, 0.75) };
}
