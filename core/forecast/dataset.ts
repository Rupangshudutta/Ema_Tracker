// Builds forecast events (features + labels) for one coin and timeframe from a closed, contiguous candle series.
import { SYSTEM, type Timeframe } from '../config/settings.ts';
import type { Candle } from '../domain/candles.ts';
import type { Direction, EmaPair } from '../domain/signal.ts';
import { FEATURE_WARMUP_BARS, FORECAST_RULES, type Features } from './config.ts';
import { sidewaysBox } from './chop.ts';
import { labelCross, replayCrosses, runMfe, type EventLabels } from './events.ts';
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
  /** Sideways box at the cross (core/forecast/chop.ts), from the same candles a live alert sees (candleHistory). */
  choppy?: boolean;
}

export interface BuildOptions {
  marginPct: number;
  periods: EmaPair;
  /** BTCUSD closes by candle start on the same timeframe, for the market feature (optional). */
  btcCloseByStart?: ReadonlyMap<number, number>;
  windowBars?: number;
  capBars?: number;
  /** Only crosses whose candle starts in [fromStart, toStart] become events (replay slices; the rest is context). */
  fromStart?: number;
  toStart?: number;
}

export function buildEvents(symbol: string, timeframe: Timeframe, candles: readonly Candle[], opts: BuildOptions): ForecastEvent[] {
  const rules = { windowBars: opts.windowBars ?? FORECAST_RULES[timeframe].windowBars, capBars: opts.capBars ?? FORECAST_RULES[timeframe].capBars };
  const crosses = replayCrosses(candles, opts.periods, opts.marginPct);
  const ind = seriesIndicators(candles);
  const crossIndices = crosses.map(c => c.index);
  const intervalMs = candles.length > 1 ? candles[1]!.start - candles[0]!.start : 0;
  const out: ForecastEvent[] = [];

  for (let n = 0; n < crosses.length; n++) {
    const c = crosses[n]!;
    if (c.candleStart < (opts.fromStart ?? Number.NEGATIVE_INFINITY) || c.candleStart > (opts.toStart ?? Number.POSITIVE_INFINITY)) continue;
    let nextOpposite: number | null = null;
    for (let m = n + 1; m < crosses.length; m++) {
      if (crosses[m]!.direction !== c.direction) {
        nextOpposite = crosses[m]!.index;
        break;
      }
    }
    const labels = labelCross(candles, c, nextOpposite, rules);
    if (c.index >= FEATURE_WARMUP_BARS) {
      // The previous cross's run as it stood at this close (it ends here, or at its cap if that came first).
      const prev = crosses[n - 1];
      const prevRunMfe = prev ? runMfe(candles, prev.index, prev.direction, Math.min(c.index, prev.index + rules.capBars)) : Number.NaN;
      const btcNow = opts.btcCloseByStart?.get(c.candleStart);
      const btcThen = opts.btcCloseByStart?.get(c.candleStart - 20 * intervalMs);
      const btcRet20 = btcNow && btcThen ? (btcNow / btcThen - 1) * 100 : Number.NaN;
      const choppy = sidewaysBox(candles.slice(Math.max(0, c.index - SYSTEM.signal.candleHistory + 1), c.index + 1), timeframe) !== null;
      out.push({ symbol, timeframe, direction: c.direction, candleStart: c.candleStart, entry: c.close, features: featuresAt(ind, c.index, c.direction, { crossIndices, prevRunMfe, btcRet20 }), labels, choppy });
    }
  }
  return out;
}
