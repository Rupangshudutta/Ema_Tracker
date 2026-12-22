// Candle indicators for the forecast features. Every function returns an array aligned to the input candles:
// element i uses candles 0..i only (no look-ahead) and is NaN until the indicator has enough history.
// Wilder smoothing is used for ATR, RSI and ADX, as in Wilder's original definitions.
import type { Candle } from '../domain/candles.ts';

const nanArray = (n: number): number[] => new Array<number>(n).fill(Number.NaN);

/** True range: the candle's high-low range widened to include a gap from the previous close. */
export function trueRanges(candles: readonly Candle[]): number[] {
  return candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const prev = candles[i - 1]!.close;
    return Math.max(c.high - c.low, Math.abs(c.high - prev), Math.abs(c.low - prev));
  });
}

/**
 * Wilder ATR. Seeded with the mean of the first `period` true ranges after the first candle (which has no previous
 * close), so the first value appears at index `period`; then ATR = ((period - 1) * previous + TR) / period.
 */
export function atr(candles: readonly Candle[], period = 14): number[] {
  const out = nanArray(candles.length);
  if (candles.length <= period) return out;
  const tr = trueRanges(candles);
  let value = 0;
  for (let i = 1; i <= period; i++) value += tr[i]!;
  value /= period;
  out[period] = value;
  for (let i = period + 1; i < candles.length; i++) {
    value = ((period - 1) * value + tr[i]!) / period;
    out[i] = value;
  }
  return out;
}

/** EMA aligned to the input (NaN before the seed), seeded with the mean of the first `period` values. */
export function emaAligned(values: readonly number[], period: number): number[] {
  const out = nanArray(values.length);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let ema = 0;
  for (let i = 0; i < period; i++) ema += values[i]!;
  ema /= period;
  out[period - 1] = ema;
  for (let i = period; i < values.length; i++) {
    ema = (values[i]! - ema) * k + ema;
    out[i] = ema;
  }
  return out;
}

/** Wilder RSI. 100 when there were only gains, 0 for only losses, 50 for a flat stretch. */
export function rsi(closes: readonly number[], period = 14): number[] {
  const out = nanArray(closes.length);
  if (closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  const value = (): number => (gain === 0 && loss === 0 ? 50 : loss === 0 ? 100 : 100 - 100 / (1 + gain / loss));
  out[period] = value();
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    gain = ((period - 1) * gain + Math.max(d, 0)) / period;
    loss = ((period - 1) * loss + Math.max(-d, 0)) / period;
    out[i] = value();
  }
  return out;
}

export interface AdxSeries {
  adx: number[];
  plusDi: number[];
  minusDi: number[];
}

/** Wilder ADX with +DI and -DI. DI values start at index `period`, ADX at index 2 * period - 1. */
export function adx(candles: readonly Candle[], period = 14): AdxSeries {
  const n = candles.length;
  const res: AdxSeries = { adx: nanArray(n), plusDi: nanArray(n), minusDi: nanArray(n) };
  if (n <= 2 * period) return res;
  const tr = trueRanges(candles);
  const plusDm: number[] = [0];
  const minusDm: number[] = [0];
  for (let i = 1; i < n; i++) {
    const up = candles[i]!.high - candles[i - 1]!.high;
    const down = candles[i - 1]!.low - candles[i]!.low;
    plusDm.push(up > down && up > 0 ? up : 0);
    minusDm.push(down > up && down > 0 ? down : 0);
  }
  let trS = 0;
  let pS = 0;
  let mS = 0;
  for (let i = 1; i <= period; i++) {
    trS += tr[i]!;
    pS += plusDm[i]!;
    mS += minusDm[i]!;
  }
  const dx: number[] = nanArray(n);
  const step = (i: number): void => {
    const p = trS > 0 ? (100 * pS) / trS : 0;
    const m = trS > 0 ? (100 * mS) / trS : 0;
    res.plusDi[i] = p;
    res.minusDi[i] = m;
    dx[i] = p + m > 0 ? (100 * Math.abs(p - m)) / (p + m) : 0;
  };
  step(period);
  for (let i = period + 1; i < n; i++) {
    trS = trS - trS / period + tr[i]!;
    pS = pS - pS / period + plusDm[i]!;
    mS = mS - mS / period + minusDm[i]!;
    step(i);
  }
  let value = 0;
  for (let i = period; i < 2 * period; i++) value += dx[i]!;
  value /= period;
  res.adx[2 * period - 1] = value;
  for (let i = 2 * period; i < n; i++) {
    value = ((period - 1) * value + dx[i]!) / period;
    res.adx[i] = value;
  }
  return res;
}

/**
 * Choppiness Index over `period` candles: 100 * log10(sum of true ranges / (highest high - lowest low)) / log10(period).
 * Near 100 = sideways (lots of movement, little progress); near 0 = a straight trend. Usual cut-offs: 61.8 and 38.2.
 */
export function choppiness(candles: readonly Candle[], period = 14): number[] {
  const out = nanArray(candles.length);
  const tr = trueRanges(candles);
  for (let i = period; i < candles.length; i++) {
    let sum = 0;
    let hi = Number.NEGATIVE_INFINITY;
    let lo = Number.POSITIVE_INFINITY;
    for (let j = i - period + 1; j <= i; j++) {
      sum += tr[j]!;
      hi = Math.max(hi, candles[j]!.high);
      lo = Math.min(lo, candles[j]!.low);
    }
    out[i] = hi > lo ? (100 * Math.log10(sum / (hi - lo))) / Math.log10(period) : 100;
  }
  return out;
}

/** Kaufman efficiency ratio: net move over `period` candles divided by the sum of candle-to-candle moves (0 to 1). */
export function efficiencyRatio(closes: readonly number[], period = 20): number[] {
  const out = nanArray(closes.length);
  for (let i = period; i < closes.length; i++) {
    let path = 0;
    for (let j = i - period + 1; j <= i; j++) path += Math.abs(closes[j]! - closes[j - 1]!);
    out[i] = path > 0 ? Math.abs(closes[i]! - closes[i - period]!) / path : 0;
  }
  return out;
}

/** Bollinger band width (upper - lower) / middle, in percent, with a population standard deviation. */
export function bollingerWidthPct(closes: readonly number[], period = 20, mult = 2): number[] {
  const out = nanArray(closes.length);
  for (let i = period - 1; i < closes.length; i++) {
    let mean = 0;
    for (let j = i - period + 1; j <= i; j++) mean += closes[j]!;
    mean /= period;
    let v = 0;
    for (let j = i - period + 1; j <= i; j++) v += (closes[j]! - mean) ** 2;
    out[i] = mean > 0 ? (200 * mult * Math.sqrt(v / period)) / mean : Number.NaN;
  }
  return out;
}

/** Percent of the last `lookback` finite values (including the current one) at or below the current value. */
export function percentRank(values: readonly number[], lookback = 100): number[] {
  const out = nanArray(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (!Number.isFinite(v)) continue;
    let seen = 0;
    let below = 0;
    for (let j = Math.max(0, i - lookback + 1); j <= i; j++) {
      const w = values[j]!;
      if (!Number.isFinite(w)) continue;
      seen++;
      if (w <= v) below++;
    }
    if (seen >= Math.min(lookback, 20)) out[i] = (100 * below) / seen;
  }
  return out;
}
