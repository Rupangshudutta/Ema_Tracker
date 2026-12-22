// Walk-forward evaluation: each test cross is forecast only from events whose labels were complete before it
// happened, exactly as live forecasts will be. The result decides a coin's confidence level.
import type { Direction } from '../domain/signal.ts';
import { DEFAULT_MODEL, type ModelConfig } from './config.ts';
import { baselineMaxRun, forecast, type LabeledEvent, type Range } from './model.ts';
import type { ForecastEvent } from './dataset.ts';

/** Pinball (quantile) loss of predicting `predicted` for quantile q when `actual` happened. */
export function pinball(actual: number, predicted: number, q: number): number {
  const e = actual - predicted;
  return Math.max(q * e, (q - 1) * e);
}

export function rangeLoss(actual: number, r: Range): number {
  return (pinball(actual, r.p25, 0.25) + pinball(actual, r.p50, 0.5) + pinball(actual, r.p75, 0.75)) / 3;
}

export type Confidence = 'high' | 'medium' | 'low';

export interface WalkForwardResult {
  direction: Direction;
  /** Completed events of this coin and side. */
  events: number;
  /** Events that were forecast in the test part. */
  tested: number;
  /** Mean pinball loss of the model and of the coin's plain baseline on the max run. */
  modelLoss: number;
  baselineLoss: number;
  /** 1 - model / baseline: 0.05 means 5% better than the baseline. */
  improvement: number;
  /** Share of actual max runs inside the forecast 25 to 75% range (honest is about 0.5). */
  coverage: number;
  /** Brier score of the +1% chance (lower is better) and of the baseline's frequency. */
  brier1: number;
  baselineBrier1: number;
  confidence: Confidence;
}

const complete = (e: ForecastEvent): e is LabeledEvent => e.labels !== null;

/** Running sums of a walk-forward test, so it can be run a few events at a time (free plan: 10 ms of CPU a run). */
export interface WalkForwardSums {
  tested: number;
  modelLoss: number;
  baselineLoss: number;
  inside: number;
  brier: number;
  baselineBrier: number;
}

export const emptySums = (): WalkForwardSums => ({ tested: 0, modelLoss: 0, baselineLoss: 0, inside: 0, brier: 0, baselineBrier: 0 });

/** Index of the first test event: the last `testShare` of the coin's completed events are tested. */
export const testStart = (events: number, testShare = 0.25): number => Math.floor(events * (1 - testShare));

/**
 * Tests events [from, to) of `mine` (completed events of one coin and side, oldest first). Each is forecast only from
 * events whose labels were complete before its candle, as a live forecast would be.
 */
export function evaluateSlice(mine: readonly LabeledEvent[], pool: readonly LabeledEvent[], from: number, to: number, sums: WalkForwardSums, cfg: ModelConfig = DEFAULT_MODEL): WalkForwardSums {
  const out = { ...sums };
  for (let t = from; t < Math.min(to, mine.length); t++) {
    const e = mine[t]!;
    const known = (h: LabeledEvent): boolean => h.labels.completeAtStart < e.candleStart;
    const history = mine.filter(known);
    if (history.length < 10) continue;
    const f = forecast(history, pool.filter(h => known(h) && h.symbol !== e.symbol), e.features, e.candleStart, cfg);
    if (!f) continue;
    const actual = e.labels.mfePct;
    const hit = actual >= 1 ? 1 : 0;
    const baseRate = history.filter(h => h.labels.mfePct >= 1).length / history.length;
    out.modelLoss += rangeLoss(actual, f.maxRun);
    out.baselineLoss += rangeLoss(actual, baselineMaxRun(history));
    out.inside += actual >= f.maxRun.p25 && actual <= f.maxRun.p75 ? 1 : 0;
    out.brier += (f.reach1 - hit) ** 2;
    out.baselineBrier += (baseRate - hit) ** 2;
    out.tested++;
  }
  return out;
}

export function summarise(direction: Direction, events: number, s: WalkForwardSums): WalkForwardResult {
  const div = (a: number): number => (s.tested ? a / s.tested : Number.NaN);
  const res: WalkForwardResult = {
    direction,
    events,
    tested: s.tested,
    modelLoss: div(s.modelLoss),
    baselineLoss: div(s.baselineLoss),
    improvement: s.tested && s.baselineLoss > 0 ? 1 - s.modelLoss / s.baselineLoss : Number.NaN,
    coverage: div(s.inside),
    brier1: div(s.brier),
    baselineBrier1: div(s.baselineBrier),
    confidence: 'low'
  };
  res.confidence = confidenceOf(res);
  return res;
}

/** The whole test in one go (scripts and tests; the engine runs it in slices). */
export function walkForward(own: readonly ForecastEvent[], pooled: readonly ForecastEvent[], direction: Direction, cfg: ModelConfig = DEFAULT_MODEL, testShare = 0.25): WalkForwardResult {
  const mine = own.filter(complete).filter(e => e.direction === direction).sort((a, b) => a.candleStart - b.candleStart);
  const pool = pooled.filter(complete).filter(e => e.direction === direction);
  return summarise(direction, mine.length, evaluateSlice(mine, pool, testStart(mine.length, testShare), mine.length, emptySums(), cfg));
}

/**
 * High: at least 100 events, 30 tested, 5% better than the baseline and an honest range (40 to 60% inside).
 * Medium: at least 30 tested and better than the baseline. Low: anything else (the forecast leans on all coins).
 */
export function confidenceOf(r: Pick<WalkForwardResult, 'events' | 'tested' | 'improvement' | 'coverage'>): Confidence {
  if (r.events >= 100 && r.tested >= 30 && r.improvement >= 0.05 && r.coverage >= 0.4 && r.coverage <= 0.6) return 'high';
  if (r.tested >= 30 && r.improvement > 0) return 'medium';
  return 'low';
}
