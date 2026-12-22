// Builds forecast events (features + labels) for one coin and timeframe from a closed, contiguous candle series.
import type { Timeframe } from '../config/settings.ts';
import type { Candle } from '../domain/candles.ts';
import type { Direction, EmaPair } from '../domain/signal.ts';
import { FEATURE_WARMUP_BARS, FORECAST_RULES, type Features } from './config.ts';
import { labelCross, replayCrosses, type EventLabels } from './events.ts';
import { featuresAt, seriesIndicators } from './features.ts';

export interface ForecastEvent {
  symbol: string;
  timeframe: Timeframe;
  direction: Direction;
  /** Start of the cross candle (the alert's candle), epoch ms. */
  candleStart: number;
  /** Close of the cross candle: the entry price every label is measured from. */
  entry: number;
  features: Features;
  /** Null while the run or the fixed window is still open. */
  labels: EventLabels | null;
}

export interface BuildOptions {
  marginPct: number;
  periods: EmaPair;
  /** BTCUSD closes by candle start on the same timeframe, for the market feature (optional). */
  btcCloseByStart?: ReadonlyMap<number, number>;
  windowBars?: number;
  capBars?: number;
}

export function buildEvents(symbol: string, timeframe: Timeframe, candles: readonly Candle[], opts: BuildOptions): ForecastEvent[] {
  const rules = { windowBars: opts.windowBars ?? FORECAST_RULES[timeframe].windowBars, capBars: opts.capBars ?? FORECAST_RULES[timeframe].capBars };
  const crosses = replayCrosses(candles, opts.periods, opts.marginPct);
  const ind = seriesIndicators(candles);
  const crossIndices = crosses.map(c => c.index);
  const intervalMs = candles.length > 1 ? candles[1]!.start - candles[0]!.start : 0;
  const out: ForecastEvent[] = [];
  let prev: { index: number; labels: EventLabels | null } | null = null;

  for (let n = 0; n < crosses.length; n++) {
    const c = crosses[n]!;
    let nextOpposite: number | null = null;
    for (let m = n + 1; m < crosses.length; m++) {
      if (crosses[m]!.direction !== c.direction) {
        nextOpposite = crosses[m]!.index;
        break;
      }
    }
    const labels = labelCross(candles, c, nextOpposite, rules);
    if (c.index >= FEATURE_WARMUP_BARS) {
      const prevRunMfe = prev?.labels && prev.index + prev.labels.runBars <= c.index ? prev.labels.mfePct : Number.NaN;
      const btcNow = opts.btcCloseByStart?.get(c.candleStart);
      const btcThen = opts.btcCloseByStart?.get(c.candleStart - 20 * intervalMs);
      const btcRet20 = btcNow && btcThen ? (btcNow / btcThen - 1) * 100 : Number.NaN;
      out.push({ symbol, timeframe, direction: c.direction, candleStart: c.candleStart, entry: c.close, features: featuresAt(ind, c.index, c.direction, { crossIndices, prevRunMfe, btcRet20 }), labels });
    }
    prev = { index: c.index, labels };
  }
  return out;
}
