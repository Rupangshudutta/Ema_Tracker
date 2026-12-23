// History replay and labels. A CONFIRMED alert is a deterministic function of closed candles and the margin, so
// running the bot's own rule (evaluateConfirmed) over stored history finds the same crosses the bot would have sent.
// Labels describe what price did after each cross; they only use candles after the cross candle.
import type { Candle } from '../domain/candles.ts';
import { evaluateConfirmed, type Direction, type EmaPair } from '../domain/signal.ts';

export interface ReplayCross {
  /** Index of the cross candle in the series. */
  index: number;
  direction: Direction;
  candleStart: number;
  close: number;
  emaFast: number;
  emaSlow: number;
}

/**
 * Every confirmed cross in a closed, ascending, contiguous series. Crosses inside the EMA run-in (6 x slow period
 * candles) are skipped, because their EMAs still carry seed error and the live bot would not report them.
 */
export function replayCrosses(candles: readonly Candle[], periods: EmaPair, marginPct: number): ReplayCross[] {
  const warmup = periods.slow * 6;
  if (candles.length <= warmup) return [];
  const res = evaluateConfirmed(candles, periods, marginPct, null, candles[warmup]!.start);
  const indexByStart = new Map(candles.map((c, i) => [c.start, i]));
  return res.crosses.map(c => ({ index: indexByStart.get(c.candleStart)!, direction: c.direction, candleStart: c.candleStart, close: c.close, emaFast: c.emaFast, emaSlow: c.emaSlow }));
}

export interface EventLabels {
  /** Best move in the cross direction before the run ends, percent of entry (>= 0). */
  mfePct: number;
  /** Worst move against the cross before that best point, percent of entry (>= 0). */
  maePct: number;
  /** Move at the end of the run (opposite cross or cap), signed so that positive = in the cross direction. */
  exitPct: number;
  /** Bars from the cross to the end of the run. */
  runBars: number;
  /** The run reached the cap, so runBars is only a lower bound for how long the move lasted. */
  runCapped: boolean;
  /** Bars from the cross to the best point. */
  barsToPeak: number;
  /** Best move in the cross direction within the fixed window, percent (>= 0). */
  windowMaxPct: number;
  /** Close at the end of the fixed window, signed so that positive = in the cross direction. */
  windowClosePct: number;
  /** Start of the last candle needed to complete these labels (no training use before it has closed). */
  completeAtStart: number;
}

/**
 * Labels for the cross at `cross.index`, or null while they are not complete yet (the run or the window still needs
 * candles that have not closed). `nextOppositeIndex` is the index of the next opposite confirmed cross, if any.
 */
export function labelCross(
  candles: readonly Candle[],
  cross: { index: number; direction: Direction },
  nextOppositeIndex: number | null,
  rules: { windowBars: number; capBars: number }
): EventLabels | null {
  const i = cross.index;
  const entry = candles[i]!.close;
  const up = cross.direction === 'up';
  const runEnd = nextOppositeIndex !== null && nextOppositeIndex - i <= rules.capBars ? nextOppositeIndex : i + rules.capBars;
  const runCapped = !(nextOppositeIndex !== null && nextOppositeIndex - i <= rules.capBars);
  const lastNeeded = Math.max(runEnd, i + rules.windowBars);
  if (lastNeeded >= candles.length) return null;

  const favour = (c: Candle): number => (up ? (c.high / entry - 1) * 100 : (1 - c.low / entry) * 100);
  const against = (c: Candle): number => (up ? (1 - c.low / entry) * 100 : (c.high / entry - 1) * 100);
  const signed = (price: number): number => (up ? (price / entry - 1) * 100 : (1 - price / entry) * 100);

  let mfe = 0;
  let peak = i;
  for (let j = i + 1; j <= runEnd; j++) {
    const f = favour(candles[j]!);
    if (f > mfe) {
      mfe = f;
      peak = j;
    }
  }
  let mae = 0;
  for (let j = i + 1; j <= peak; j++) mae = Math.max(mae, against(candles[j]!));
  let windowMax = 0;
  for (let j = i + 1; j <= i + rules.windowBars; j++) windowMax = Math.max(windowMax, favour(candles[j]!));

  return {
    mfePct: mfe,
    maePct: mae,
    exitPct: signed(candles[runEnd]!.close),
    runBars: runEnd - i,
    runCapped,
    barsToPeak: peak - i,
    windowMaxPct: windowMax,
    windowClosePct: signed(candles[i + rules.windowBars]!.close),
    completeAtStart: candles[lastNeeded]!.start
  };
}

/**
 * Best move of a run in its own direction: the highest high (bullish) or lowest low (bearish) of candles
 * from + 1 .. to against the close of candle `from`, in percent (>= 0). This is the previous run's max run as it
 * stood when the next cross closed, so it uses no candle after `to` (the prev_run_mfe feature).
 */
export function runMfe(candles: readonly Candle[], from: number, direction: Direction, to: number): number {
  const entry = candles[from]?.close;
  if (entry === undefined || !(entry > 0) || to <= from || to >= candles.length) return Number.NaN;
  let best = 0;
  for (let j = from + 1; j <= to; j++) {
    const c = candles[j]!;
    best = Math.max(best, direction === 'up' ? (c.high / entry - 1) * 100 : (1 - c.low / entry) * 100);
  }
  return best;
}

/** Splits candles into contiguous runs (no missing candle inside a run), dropping duplicates. */
export function contiguousSegments(candles: readonly Candle[], intervalMs: number): Candle[][] {
  const sorted = [...candles].filter(c => Number.isFinite(c.close) && c.close > 0 && c.start % intervalMs === 0).sort((a, b) => a.start - b.start);
  const out: Candle[][] = [];
  let run: Candle[] = [];
  for (const c of sorted) {
    const last = run[run.length - 1];
    if (last && c.start === last.start) continue;
    if (last && c.start - last.start !== intervalMs) {
      out.push(run);
      run = [];
    }
    run.push(c);
  }
  if (run.length) out.push(run);
  return out;
}
