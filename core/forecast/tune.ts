// The weekly tuner (phase 1 of the neural network plan): searches the nearest-neighbour model's settings for one
// timeframe on finished crosses, honestly. Every coin's crosses are split in time: the oldest half is only history,
// the next quarter ("validation") is where settings are searched, and the newest quarter ("test") is used once, at
// the end, to judge the winner against the setting in use. Each tested cross is forecast exactly as a live forecast
// would be: from its own coin's crosses that had finished before it (newest 500) and other coins' (newest 200).
// It runs outside Cloudflare (scripts/forecast-tune.ts on GitHub Actions or a PC): it is far too heavy for 10 ms.
import type { Direction } from '../domain/signal.ts';
import { DEFAULT_MODEL, FEATURE_NAMES, modelConfigKey, type FeatureName, type ModelConfig } from './config.ts';
import { rangeLoss, spearman } from './evaluate.ts';
import { baselineMaxRun, forecast, type LabeledEvent } from './model.ts';

export interface TuneOptions {
  /** Newest share of each coin and side's crosses kept for the final test, and the share before it for the search. */
  testShare: number;
  validShare: number;
  /** At most this many crosses per coin and side in each of the two parts (the newest ones). */
  maxTestsPerSide: number;
  /** History a forecast reads, as the live service does (OWN_LIMIT and POOL_LIMIT in service.ts). */
  ownLimit: number;
  poolLimit: number;
  /** A tuned setting is accepted only if it beats the setting in use by this share on the test part... */
  minGain: number;
  /** ...with at least this many tested crosses and the 25 to 75% band holding between these shares of actual runs. */
  minTested: number;
  coverage: readonly [number, number];
  /** Wall-clock time (epoch ms) after which the search stops and keeps the best setting found so far. */
  deadline: number;
}

export const DEFAULT_TUNE_OPTIONS: TuneOptions = {
  testShare: 0.25,
  validShare: 0.25,
  maxTestsPerSide: 40,
  ownLimit: 500,
  poolLimit: 200,
  minGain: 0.02,
  minTested: 100,
  coverage: [0.35, 0.65],
  deadline: Number.POSITIVE_INFINITY
};

/** One cross to forecast, with the history a live forecast would have had for it. Independent of the setting. */
interface Case {
  e: LabeledEvent;
  own: LabeledEvent[];
  pool: LabeledEvent[];
  baselineLoss: number;
}

export interface SplitScore {
  tested: number;
  /** Mean pinball loss of the max run (25/50/75%), and of the coin's plain average. */
  loss: number;
  baselineLoss: number;
  /** Share of actual max runs inside the 25 to 75% band (honest is about 0.5). */
  coverage: number;
  /** Spearman correlation of forecast median and actual max run. */
  rank: number;
}

export interface TuneResult {
  timeframe: string;
  /** Finished crosses of this timeframe (all coins), and settings tried. */
  events: number;
  evaluations: number;
  /** The search stopped at the deadline before trying everything. */
  stoppedEarly: boolean;
  /** Validation scores (where the search ran) and test scores (the honest ones) of the setting in use and the new one. */
  validation: { current: SplitScore; tuned: SplitScore };
  test: { current: SplitScore; tuned: SplitScore };
  /** 1 - tuned / current test loss: 0.05 = 5% better than the setting in use. */
  gain: number;
  accepted: boolean;
  /** Why it was not accepted (empty when accepted). */
  reason: string;
  config: ModelConfig;
}

const groupKey = (e: LabeledEvent): string => `${e.symbol}|${e.direction}`;

/** Splits each coin and side in time and attaches the history every tested cross would have had live. */
function buildCases(events: readonly LabeledEvent[], o: TuneOptions): { valid: Case[]; test: Case[] } {
  const groups = new Map<string, LabeledEvent[]>();
  for (const e of events) {
    const k = groupKey(e);
    let g = groups.get(k);
    if (!g) groups.set(k, (g = []));
    g.push(e);
  }
  // Pooled history per side, newest first (as pooledEvents returns it).
  const bySide: Record<Direction, LabeledEvent[]> = { up: [], down: [] };
  for (const e of events) bySide[e.direction].push(e);
  for (const d of ['up', 'down'] as const) bySide[d].sort((a, b) => b.candleStart - a.candleStart);

  const valid: Case[] = [];
  const test: Case[] = [];
  for (const g of groups.values()) {
    g.sort((a, b) => a.candleStart - b.candleStart);
    const n = g.length;
    const testFrom = Math.floor(n * (1 - o.testShare));
    const validFrom = Math.floor(n * (1 - o.testShare - o.validShare));
    const take = (from: number, to: number, into: Case[]): void => {
      for (let t = Math.max(from, to - o.maxTestsPerSide); t < to; t++) {
        const e = g[t]!;
        const known = (h: LabeledEvent): boolean => h.labels.completeAtStart < e.candleStart;
        const own = g.filter(known).slice(-o.ownLimit);
        if (own.length < 10) continue; // as the in-Worker test does
        const pool: LabeledEvent[] = [];
        for (const h of bySide[e.direction]) {
          if (pool.length >= o.poolLimit) break;
          if (h.symbol !== e.symbol && known(h)) pool.push(h);
        }
        into.push({ e, own, pool, baselineLoss: rangeLoss(e.labels.mfePct, baselineMaxRun(own)) });
      }
    };
    take(validFrom, testFrom, valid);
    take(testFrom, n, test);
  }
  return { valid, test };
}

interface Prediction {
  p25: number;
  p50: number;
  p75: number;
  actual: number;
  baselineLoss: number;
}

function predict(cases: readonly Case[], cfg: ModelConfig): Prediction[] {
  const out: Prediction[] = [];
  for (const c of cases) {
    const f = forecast(c.own, c.pool, c.e.features, c.e.candleStart, cfg);
    if (!f) continue;
    out.push({ ...f.maxRun, actual: c.e.labels.mfePct, baselineLoss: c.baselineLoss });
  }
  return out;
}

/** Scores predictions, optionally with the band rescaled around the median (cheap: no new forecasts). */
function score(preds: readonly Prediction[], bandScale = 1): SplitScore {
  let loss = 0;
  let base = 0;
  let inside = 0;
  const pairs: [number, number][] = [];
  for (const p of preds) {
    const r = { p25: Math.max(0, p.p50 - bandScale * (p.p50 - p.p25)), p50: p.p50, p75: p.p50 + bandScale * (p.p75 - p.p50) };
    loss += rangeLoss(p.actual, r);
    base += p.baselineLoss;
    if (p.actual >= r.p25 && p.actual <= r.p75) inside++;
    pairs.push([p.p50, p.actual]);
  }
  const n = preds.length;
  return { tested: n, loss: n ? loss / n : Number.NaN, baselineLoss: n ? base / n : Number.NaN, coverage: n ? inside / n : Number.NaN, rank: spearman(pairs) };
}

/** Changes the search tries from a setting, one knob at a time (each is a full setting). */
function neighbours(c: ModelConfig): ModelConfig[] {
  const out: ModelConfig[] = [];
  for (const uniformShare of [0, 0.1, 0.25, 0.5, 0.75]) out.push({ ...c, uniformShare });
  for (const halfLifeDays of [60, 120, 180, 365, 730]) out.push({ ...c, halfLifeDays });
  for (const [kMin, kMax] of [[10, 20], [15, 40], [20, 80], [30, 120]] as const) out.push({ ...c, kMin, kMax });
  for (const poolPrior of [30, 100, 300]) out.push({ ...c, poolPrior });
  return out;
}

/** Adds or removes one feature (at least two stay in). */
function featureToggles(c: ModelConfig): ModelConfig[] {
  const out: ModelConfig[] = [];
  for (const name of FEATURE_NAMES) {
    const has = c.features.includes(name);
    if (has && c.features.length <= 2) continue;
    const next: FeatureName[] = has ? c.features.filter(f => f !== name) : FEATURE_NAMES.filter(f => f === name || c.features.includes(f));
    out.push({ ...c, features: next });
  }
  return out;
}

/** The band scale that brings validation coverage closest to 50% (ties: the lower loss). */
function bestBandScale(preds: readonly Prediction[]): number {
  let best = 1;
  let bestKey: [number, number] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let s = 0.5; s <= 2.0001; s += 0.1) {
    const sc = score(preds, s);
    const key: [number, number] = [Math.round(Math.abs(sc.coverage - 0.5) * 100), sc.loss];
    if (key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1])) {
      bestKey = key;
      best = Math.round(s * 10) / 10;
    }
  }
  return best;
}

/**
 * Tunes one timeframe. `events` are finished crosses of all coins on that timeframe at the current margin; `current`
 * is the setting the Worker uses now. Returns the result for the setting found, accepted or not.
 */
export function tuneTimeframe(timeframe: string, events: readonly LabeledEvent[], current: ModelConfig = DEFAULT_MODEL, options: Partial<TuneOptions> = {}): TuneResult {
  const o: TuneOptions = { ...DEFAULT_TUNE_OPTIONS, ...options };
  const { valid, test } = buildCases(events, o);
  const seen = new Map<string, number>();
  let evaluations = 0;
  let stoppedEarly = false;
  const lossOf = (c: ModelConfig): number => {
    const k = modelConfigKey(c);
    const hit = seen.get(k);
    if (hit !== undefined) return hit;
    evaluations++;
    const l = score(predict(valid, c)).loss;
    seen.set(k, Number.isFinite(l) ? l : Number.POSITIVE_INFINITY);
    return seen.get(k)!;
  };
  const late = (): boolean => (Date.now() > o.deadline ? (stoppedEarly = true) : false);

  // The search starts from the setting in use with an untouched band; the band is fitted last.
  let best: ModelConfig = { ...current, bandScale: 1 };
  let bestLoss = lossOf(best);
  const tryAll = (candidates: readonly ModelConfig[]): boolean => {
    let improved = false;
    for (const c of candidates) {
      if (late()) return improved;
      const l = lossOf(c);
      // Small differences on a few hundred crosses are noise: a change must win by 0.1%.
      if (l < bestLoss * 0.999) {
        best = c;
        bestLoss = l;
        improved = true;
      }
    }
    return improved;
  };
  if (valid.length) {
    for (let pass = 0; pass < 2 && !late(); pass++) {
      let changed = tryAll(neighbours(best));
      for (let round = 0; round < 3 && !late(); round++) {
        if (!tryAll(featureToggles(best))) break;
        changed = true;
      }
      if (!changed) break;
    }
    best = { ...best, bandScale: bestBandScale(predict(valid, best)) };
  }

  const validation = { current: score(predict(valid, current)), tuned: score(predict(valid, best)) };
  const t = { current: score(predict(test, current)), tuned: score(predict(test, best)) };
  const gain = t.current.loss > 0 && Number.isFinite(t.tuned.loss) ? 1 - t.tuned.loss / t.current.loss : Number.NaN;
  let reason = '';
  if (t.tuned.tested < o.minTested) reason = `only ${t.tuned.tested} crosses to test (need ${o.minTested})`;
  else if (!(gain >= o.minGain)) reason = `${Number.isFinite(gain) ? (gain * 100).toFixed(1) : '?'}% better than the setting in use (need ${(o.minGain * 100).toFixed(0)}%)`;
  else if (!(t.tuned.coverage >= o.coverage[0] && t.tuned.coverage <= o.coverage[1])) reason = `the 25 to 75% band held ${(t.tuned.coverage * 100).toFixed(0)}% of actual runs (need ${o.coverage[0] * 100} to ${o.coverage[1] * 100}%)`;
  return { timeframe, events: events.length, evaluations, stoppedEarly, validation, test: t, gain, accepted: reason === '', reason, config: best };
}
