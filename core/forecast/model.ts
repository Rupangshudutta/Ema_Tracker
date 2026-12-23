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
  /** Which model made it (set by the forecast service; absent in stored forecasts from before 2026-12-23). */
  model?: ForecastModelInfo;
  /**
   * What the other model said, when a neural network is stored for this timeframe: the plain forecast when the
   * network made this one, the network's when it did not. Kept with the forecast so the daily report can compare
   * the two on the same crosses once their runs finish.
   */
  shadow?: { neural: boolean; maxRun: Range; reach1: number };
}

export interface ForecastModelInfo {
  /** The weekly tuner's setting (true) or the default setting of the nearest-neighbour model. */
  tuned: boolean;
  /** Share of the neural network's correction used (null: the network was not used). */
  neural: number | null;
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
 * Example weights: every example gets uniformShare/N and each of the k nearest gets another (1 - uniformShare)/k (0.5
 * each by default, the Forecast v4 blend), then each is multiplied by a recency factor (halves every halfLifeDays) and
 * the total is normalised to 1.
 */
export function neighbourWeights(history: readonly LabeledEvent[], x: Features, nowMs: number, cfg: ModelConfig): { weights: number[]; k: number } {
  const n = history.length;
  if (!n) return { weights: [], k: 0 };
  const k = Math.min(n, Math.max(cfg.kMin, Math.min(cfg.kMax, Math.round(Math.sqrt(n)))));
  const s = scalerFor(history, cfg.features);
  // Distances with plain arrays (this runs inside a 10 ms CPU budget on the free plan).
  const m = cfg.features.length;
  const med = cfg.features.map(f => s.median[f]!);
  const iqr = cfg.features.map(f => s.iqr[f]!);
  const sc = (j: number, v: number): number => (!Number.isFinite(v) || !Number.isFinite(iqr[j]!) || iqr[j]! <= 0 ? 0 : Math.max(-5, Math.min(5, (v - med[j]!) / iqr[j]!)));
  const xs = cfg.features.map((f, j) => sc(j, x[f]));
  const d = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const f = history[i]!.features;
    let sum = 0;
    for (let j = 0; j < m; j++) sum += Math.abs(xs[j]! - sc(j, f[cfg.features[j]!]));
    d[i] = m ? sum / m : 0;
  }
  // The k nearest (ties: the newer first), by selection: k is at most 40.
  const best: number[] = [];
  const before = (a: number, b: number): boolean => d[a]! < d[b]! || (d[a] === d[b] && history[a]!.candleStart > history[b]!.candleStart);
  for (let i = 0; i < n; i++) {
    if (best.length === k && !before(i, best[k - 1]!)) continue;
    let pos = best.length === k ? k - 1 : best.length;
    if (best.length < k) best.push(i);
    while (pos > 0 && before(i, best[pos - 1]!)) {
      best[pos] = best[pos - 1]!;
      pos--;
    }
    best[pos] = i;
  }
  const w = new Array<number>(n).fill(cfg.uniformShare / n);
  for (const i of best) w[i]! += (1 - cfg.uniformShare) / k;
  const dayMs = 86_400_000;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const ageDays = Math.max(0, (nowMs - history[i]!.candleStart) / dayMs);
    w[i] = w[i]! * 0.5 ** (ageDays / cfg.halfLifeDays);
    total += w[i]!;
  }
  for (let i = 0; i < n; i++) w[i] = w[i]! / total;
  return { weights: w, k };
}

/** The scaler of a history list, kept while the same list is reused (forecasts read cached lists). */
const scalers = new WeakMap<readonly LabeledEvent[], { features: readonly FeatureName[]; scaler: Scaler }>();
function scalerFor(history: readonly LabeledEvent[], features: readonly FeatureName[]): Scaler {
  const hit = scalers.get(history);
  if (hit && hit.features === features) return hit.scaler;
  const scaler = fitScaler(history, features);
  scalers.set(history, { features, scaler });
  return scaler;
}

/** Weighted quantile: the first value whose cumulative weight reaches q. */
export function weightedQuantile(values: readonly number[], weights: readonly number[], q: number): number {
  return weightedQuantiles(values, weights, [q])[0]!;
}

/** Several weighted quantiles (ascending qs) from one sort. */
export function weightedQuantiles(values: readonly number[], weights: readonly number[], qs: readonly number[]): number[] {
  const idx: number[] = [];
  let total = 0;
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i]!) && weights[i]! > 0) {
      idx.push(i);
      total += weights[i]!;
    }
  }
  if (!idx.length) return qs.map(() => Number.NaN);
  idx.sort((a, b) => values[a]! - values[b]!);
  const out: number[] = [];
  let acc = 0;
  let qi = 0;
  for (const i of idx) {
    acc += weights[i]! / total;
    while (qi < qs.length && acc >= qs[qi]! - 1e-12) {
      out.push(values[i]!);
      qi++;
    }
    if (qi === qs.length) break;
  }
  while (out.length < qs.length) out.push(values[idx[idx.length - 1]!]!);
  return out;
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
  // bandScale moves the 25% and 75% levels toward or away from the median; a move that cannot go below 0 is kept at 0.
  const range = (values: number[], floor = Number.NEGATIVE_INFINITY): Range => {
    const [p25, p50, p75] = weightedQuantiles(values, w, [0.25, 0.5, 0.75]) as [number, number, number];
    if (cfg.bandScale === 1) return { p25, p50, p75 };
    return { p25: Math.max(floor, p50 - cfg.bandScale * (p50 - p25)), p50, p75: p50 + cfg.bandScale * (p75 - p50) };
  };
  const maxRun = inAtr(l => l.mfePct);
  // A past cross whose move cannot be scaled (ATR 0 or missing) counts as neither reaching nor missing the level
  // (0 when none can be scaled, so a test's running Brier sum never turns NaN).
  const reach = (level: number): number => {
    let hit = 0;
    let total = 0;
    samples.forEach((s, i) => {
      if (!Number.isFinite(maxRun[i]!)) return;
      total += s.w;
      if (maxRun[i]! >= level) hit += s.w;
    });
    return total > 0 ? hit / total : 0;
  };
  return {
    maxRun: range(maxRun, 0),
    windowMax: range(inAtr(l => l.windowMaxPct), 0),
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
