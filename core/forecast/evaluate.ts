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

/**
 * Tests one coin and side: the last `testShare` of its completed events are forecast in time order, each from the
 * coin's own events (and the pooled events) whose labels completed before that event's candle.
 */
export function walkForward(own: readonly ForecastEvent[], pooled: readonly ForecastEvent[], direction: Direction, cfg: ModelConfig = DEFAULT_MODEL, testShare = 0.25): WalkForwardResult {
  const mine = own.filter(complete).filter(e => e.direction === direction).sort((a, b) => a.candleStart - b.candleStart);
  const pool = pooled.filter(complete).filter(e => e.direction === direction);
  const start = Math.floor(mine.length * (1 - testShare));
  let modelLoss = 0;
  let baseLoss = 0;
  let inside = 0;
  let brier = 0;
  let baseBrier = 0;
  let tested = 0;
  for (let t = start; t < mine.length; t++) {
    const e = mine[t]!;
    const known = (h: LabeledEvent): boolean => h.labels.completeAtStart < e.candleStart;
    const history = mine.filter(known);
    if (history.length < 10) continue;
    const f = forecast(history, pool.filter(h => known(h) && h.symbol !== e.symbol), e.features, e.candleStart, cfg);
    if (!f) continue;
    const actual = e.labels.mfePct;
    const base = baselineMaxRun(history);
    const hit = actual >= 1 ? 1 : 0;
    const baseRate = history.filter(h => h.labels.mfePct >= 1).length / history.length;
    modelLoss += rangeLoss(actual, f.maxRun);
    baseLoss += rangeLoss(actual, base);
    inside += actual >= f.maxRun.p25 && actual <= f.maxRun.p75 ? 1 : 0;
    brier += (f.reach1 - hit) ** 2;
    baseBrier += (baseRate - hit) ** 2;
    tested++;
  }
  const div = (a: number): number => (tested ? a / tested : Number.NaN);
  const res: WalkForwardResult = {
    direction,
    events: mine.length,
    tested,
    modelLoss: div(modelLoss),
    baselineLoss: div(baseLoss),
    improvement: tested && baseLoss > 0 ? 1 - modelLoss / baseLoss : Number.NaN,
    coverage: div(inside),
    brier1: div(brier),
    baselineBrier1: div(baseBrier),
    confidence: 'low'
  };
  res.confidence = confidenceOf(res);
  return res;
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
