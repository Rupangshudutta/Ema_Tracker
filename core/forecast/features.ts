// Forecast features for each confirmed cross. All come from closed candles at or before the cross candle, so the
// same code serves live alerts and history replay (that is what makes backfilled history valid training data).
// Values are signed or mirrored by the cross direction, so "bigger" always means "better for this cross".
import type { Candle } from '../domain/candles.ts';
import type { Direction } from '../domain/signal.ts';
import { CHOP_RULES, FEATURE_NAMES, type Features } from './config.ts';
import { adx, atr, bollingerWidthPct, choppiness, efficiencyRatio, emaAligned, percentRank, rsi } from './indicators.ts';

export interface SeriesIndicators {
  candles: readonly Candle[];
  atr14: number[];
  atrPct: number[];
  atrRank: number[];
  bbRank: number[];
  chop: number[];
  er: number[];
  adx: number[];
  rsi: number[];
  ema9: number[];
  ema15: number[];
  ema200: number[];
  /** EMA 9/15 side on the 4x higher timeframe (+1 above, -1 below, 0 unknown), from completed higher candles only. */
  htfSide: number[];
}

/** Indicators for a whole closed series, computed once and shared by every cross in it. */
export function seriesIndicators(candles: readonly Candle[]): SeriesIndicators {
  const closes = candles.map(c => c.close);
  const atr14 = atr(candles, 14);
  const atrPct = atr14.map((a, i) => (a / candles[i]!.close) * 100);
  return {
    candles,
    atr14,
    atrPct,
    atrRank: percentRank(atrPct, 100),
    bbRank: percentRank(bollingerWidthPct(closes, 20, 2), 100),
    chop: choppiness(candles, 14),
    er: efficiencyRatio(closes, 20),
    adx: adx(candles, 14).adx,
    rsi: rsi(closes, 14),
    ema9: emaAligned(closes, 9),
    ema15: emaAligned(closes, 15),
    ema200: emaAligned(closes, 200),
    htfSide: higherTimeframeSide(candles, 4)
  };
}

/**
 * Side of EMA 9 vs EMA 15 on candles merged `factor` at a time (15m -> 1h with factor 4). Groups are aligned to
 * multiples of factor x interval in time, and only fully closed groups are used, so index i never sees the future.
 */
export function higherTimeframeSide(candles: readonly Candle[], factor: number): number[] {
  const out = new Array<number>(candles.length).fill(0);
  if (candles.length < 2) return out;
  const interval = candles[1]!.start - candles[0]!.start;
  const groupMs = interval * factor;
  const closes: number[] = [];
  const closedAt: number[] = [];
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    if ((c.start + interval) % groupMs === 0) {
      closes.push(c.close);
      closedAt.push(i);
    }
  }
  const f = emaAligned(closes, 9);
  const s = emaAligned(closes, 15);
  let g = -1;
  for (let i = 0; i < candles.length; i++) {
    while (g + 1 < closedAt.length && closedAt[g + 1]! <= i) g++;
    if (g >= 0 && Number.isFinite(f[g]!) && Number.isFinite(s[g]!)) out[i] = f[g]! > s[g]! ? 1 : f[g]! < s[g]! ? -1 : 0;
  }
  return out;
}

export interface FeatureContext {
  /** Indices of every confirmed cross in the series (both directions), ascending. */
  crossIndices: readonly number[];
  /** Max run of the previous cross on this coin and timeframe if it had finished by this cross, else NaN. */
  prevRunMfe: number;
  /** BTCUSD return over the last 20 bars on the same timeframe, percent (NaN when not supplied). */
  btcRet20: number;
}

/** The features of the cross at index i. Missing inputs come back as NaN; the model treats them as neutral. */
export function featuresAt(ind: SeriesIndicators, i: number, direction: Direction, ctx: FeatureContext): Features {
  const d = direction === 'up' ? 1 : -1;
  const c = ind.candles[i]!;
  let crosses = 0;
  for (const k of ctx.crossIndices) if (k < i && k > i - 50) crosses++;
  let hi = Number.NEGATIVE_INFINITY;
  let lo = Number.POSITIVE_INFINITY;
  for (let j = Math.max(0, i - 49); j <= i; j++) {
    hi = Math.max(hi, ind.candles[j]!.high);
    lo = Math.min(lo, ind.candles[j]!.low);
  }
  const pos = hi > lo ? (c.close - lo) / (hi - lo) : 0.5;
  let vol = 0;
  for (let j = i - 20; j < i; j++) vol += j >= 0 ? ind.candles[j]!.volume : Number.NaN;
  vol /= 20;
  const rsiNow = ind.rsi[i]!;
  const ema15Back = ind.ema15[i - 3];

  return {
    spread_atr: (d * (ind.ema9[i]! - ind.ema15[i]!)) / ind.atr14[i]!,
    ema15_slope: ema15Back !== undefined ? d * (ind.ema15[i]! / ema15Back - 1) * 100 : Number.NaN,
    prev_run_mfe: ctx.prevRunMfe,
    chop_14: ind.chop[i]!,
    er_20: ind.er[i]!,
    crosses_50: crosses,
    adx_14: ind.adx[i]!,
    atr_pct: ind.atrPct[i]!,
    atr_rank_100: ind.atrRank[i]!,
    bb_width_rank: ind.bbRank[i]!,
    ema200_side: Number.isFinite(ind.ema200[i]!) ? (d * (c.close - ind.ema200[i]!) >= 0 ? 1 : -1) : Number.NaN,
    htf_align: d * ind.htfSide[i]!,
    rsi_14: Number.isFinite(rsiNow) ? (d > 0 ? rsiNow : 100 - rsiNow) : Number.NaN,
    range_pos_50: d > 0 ? pos : 1 - pos,
    vol_rel_20: vol > 0 ? c.volume / vol : Number.NaN,
    btc_ret_20: d * ctx.btcRet20
  };
}

/** True when the market at this cross looks sideways (default rules until a coin learns its own cut-off). */
export function isChoppy(f: Pick<Features, 'chop_14' | 'crosses_50' | 'adx_14'>, rules: { chopAbove: number; crossesAtLeast: number; adxBelow: number } = CHOP_RULES): boolean {
  return f.chop_14 > rules.chopAbove || f.crosses_50 >= rules.crossesAtLeast || f.adx_14 < rules.adxBelow;
}

/** Features as a plain list in FEATURE_NAMES order (for storage). */
export function featureList(f: Features): number[] {
  return FEATURE_NAMES.map(n => f[n]);
}
