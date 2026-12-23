// Choppy (sideways) market check for the alert label and the forecast reply (owner's rule of 2026-12-23).
//
// The owner's idea, put into exact terms: on a higher timeframe, a long or medium candle (the "mother" candle) is
// followed by candles that all stay inside its high-low range. While that holds and the price is still inside the
// range, the market is sideways, and an EMA 9/15 cross on the lower timeframe is likely noise inside that box.
//
//   higher timeframe   3m/5m -> 15m, 15m/30m -> 1h, 1h -> 4h; none for 1m and 4h (see below)
//   mother candle      one of the last `lookbackBars` closed higher candles whose range (high - low) is at least
//                      `bigAtLeast` typical higher candles. A typical higher candle is the lower timeframe's ATR 14
//                      (measured just before the mother started, so the big candle cannot raise its own bar) times
//                      the square root of the number of lower candles in a higher one (random-walk scaling).
//   inside             every higher candle that closed after it, and the one still forming, stays inside its range
//                      (wicks may poke out by `wickTolerance` of the range), at least `minInside` closed higher
//                      candles have followed it, and the cross candle's close is inside the range.
//
// Chosen from the real-data study (scripts/chop-study.ts, Delta India, 8 busiest coins, 10 days of 1m to a year of
// 1h, run on GitHub Actions 2026-12-23; numbers in README.md). The box works when its candle is about 2 to 4 alert
// candles long: flagged 15m crosses then ran 1.57 ATR at the median against 2.24 for the rest (z -4.2). A box three
// or more steps up says nothing (15m with a 4h box: z +0.1), and on 1m (5m or 15m box) and 4h (1 day box) no choice
// separated the crosses (on 4h, crosses inside a daily box even ran further), so those two get no label.
//
// Everything is built from the lower-timeframe candles the alert already has (150 of them at a normal close), so the
// check costs no extra Delta call. Higher candles are grouped on multiples of their length in epoch time (UTC), the
// same way Delta and higherTimeframeSide() group them; a group with a missing lower candle is not used.
import { TIMEFRAME_MS, type Timeframe } from '../config/settings.ts';
import type { Candle } from '../domain/candles.ts';
import { atr } from './indicators.ts';

/** The higher timeframe each alert timeframe is checked on (label and length); null = no sideways label. */
export const BOX_TIMEFRAME: Readonly<Record<Timeframe, { label: string; ms: number } | null>> = {
  '1m': null,
  '3m': { label: '15m', ms: TIMEFRAME_MS['15m'] },
  '5m': { label: '15m', ms: TIMEFRAME_MS['15m'] },
  '15m': { label: '1h', ms: TIMEFRAME_MS['1h'] },
  '30m': { label: '1h', ms: TIMEFRAME_MS['1h'] },
  '1h': { label: '4h', ms: TIMEFRAME_MS['4h'] },
  '4h': null
};

export interface BoxRules {
  /** Mother candle: range at least this many typical higher candles. */
  bigAtLeast: number;
  /** Closed higher candles that must have followed the mother candle inside its range. */
  minInside: number;
  /** How many of the newest closed higher candles may be the mother candle. */
  lookbackBars: number;
  /** Share of the mother's range a wick may go past its high or low and still count as inside (closes may not). */
  wickTolerance: number;
}

/** Defaults chosen from the real-data study in README.md ("Sideways (choppy) market label"). */
export const BOX_RULES: BoxRules = { bigAtLeast: 1.5, minInside: 1, lookbackBars: 6, wickTolerance: 0.1 };

/** The sideways box found at a cross: the mother candle and how many closed higher candles stayed inside it. */
export interface SidewaysBox {
  /** Higher timeframe label ("1h"). */
  timeframe: string;
  /** Start of the mother candle, epoch ms. */
  start: number;
  high: number;
  low: number;
  /** Mother candle's range in typical higher candles (1 = an ordinary candle). */
  size: number;
  /** Closed higher candles inside it since. */
  inside: number;
}

interface HigherBar {
  start: number;
  high: number;
  low: number;
  close: number;
  /** Index of its first lower candle. */
  first: number;
}

/**
 * Groups contiguous ascending lower candles into higher candles. Complete groups come back as `bars`; the newest
 * group, when it is still forming (fewer lower candles than a full one), comes back as `forming`.
 */
export function higherBars(candles: readonly Candle[], lowerMs: number, higherMs: number): { bars: HigherBar[]; forming: HigherBar | null } {
  const per = Math.round(higherMs / lowerMs);
  const bars: HigherBar[] = [];
  let forming: HigherBar | null = null;
  let i = 0;
  while (i < candles.length) {
    const first = i;
    const c0 = candles[i]!;
    const start = Math.floor(c0.start / higherMs) * higherMs;
    const g: HigherBar = { start, high: c0.high, low: c0.low, close: c0.close, first };
    // Usable only when it starts at the higher candle's own start and has no missing lower candle.
    let ok = c0.start === start;
    for (i++; i < candles.length && candles[i]!.start < start + higherMs; i++) {
      const c = candles[i]!;
      if (c.start !== candles[i - 1]!.start + lowerMs) ok = false;
      g.high = Math.max(g.high, c.high);
      g.low = Math.min(g.low, c.low);
      g.close = c.close;
    }
    if (!ok) continue;
    if (i - first === per) bars.push(g);
    else if (i >= candles.length) forming = g; // the newest higher candle, still forming
  }
  return { bars, forming };
}

/**
 * The sideways box at the newest candle of `candles` (closed, contiguous, ascending; the newest is the cross candle),
 * or null when the market is not inside a mother candle's range.
 */
export function sidewaysBox(candles: readonly Candle[], tf: Timeframe, rules: BoxRules = BOX_RULES, higher: { label: string; ms: number } | null = BOX_TIMEFRAME[tf]): SidewaysBox | null {
  if (!higher || candles.length < 30) return null;
  const lowerMs = TIMEFRAME_MS[tf];
  const per = Math.round(higher.ms / lowerMs);
  const { bars, forming } = higherBars(candles, lowerMs, higher.ms);
  if (!bars.length) return null;
  const atr14 = atr(candles, 14);
  const lastClose = candles[candles.length - 1]!.close;
  const newest = bars.length - 1;
  // Running high and low of everything after a candidate (starts with the forming candle, if any).
  let afterHigh = forming ? forming.high : Number.NEGATIVE_INFINITY;
  let afterLow = forming ? forming.low : Number.POSITIVE_INFINITY;
  let afterCloseHigh = forming ? forming.close : Number.NEGATIVE_INFINITY;
  let afterCloseLow = forming ? forming.close : Number.POSITIVE_INFINITY;
  for (let j = newest; j >= 0 && j > newest - rules.lookbackBars; j--) {
    const m = bars[j]!;
    const inside = newest - j;
    const range = m.high - m.low;
    const yard = atr14[m.first - 1];
    if (inside >= rules.minInside && range > 0 && yard !== undefined && Number.isFinite(yard) && yard > 0) {
      const tol = rules.wickTolerance * range;
      const size = range / (yard * Math.sqrt(per));
      const contained = afterHigh <= m.high + tol && afterLow >= m.low - tol && afterCloseHigh <= m.high && afterCloseLow >= m.low;
      if (size >= rules.bigAtLeast && contained && lastClose <= m.high && lastClose >= m.low) {
        return { timeframe: higher.label, start: m.start, high: m.high, low: m.low, size, inside };
      }
    }
    afterHigh = Math.max(afterHigh, m.high);
    afterLow = Math.min(afterLow, m.low);
    afterCloseHigh = Math.max(afterCloseHigh, m.close);
    afterCloseLow = Math.min(afterCloseLow, m.close);
  }
  return null;
}
