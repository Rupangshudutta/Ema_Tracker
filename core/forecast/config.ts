// Fixed forecast settings (reviewed in git). The owner's choices of 2026-12-22 are noted where they apply.
// The fixed windows will become editable in the forecast control panel; these are the defaults.
import type { Timeframe } from '../config/settings.ts';

export interface TimeframeForecastRules {
  /** Bars after the cross for the fixed-window target (owner wants it editable later). */
  windowBars: number;
  /** The run before the opposite cross is cut here; its duration is then a lower bound. */
  capBars: number;
  /** How far back to backfill history, in days (owner: 12 months for 15m and up, 90 days for 1m to 5m). */
  depthDays: number;
}

export const FORECAST_RULES: Readonly<Record<Timeframe, TimeframeForecastRules>> = {
  '1m': { windowBars: 30, capBars: 240, depthDays: 90 },
  '3m': { windowBars: 20, capBars: 200, depthDays: 90 },
  '5m': { windowBars: 24, capBars: 200, depthDays: 90 },
  '15m': { windowBars: 16, capBars: 96, depthDays: 365 },
  '30m': { windowBars: 16, capBars: 96, depthDays: 365 },
  '1h': { windowBars: 24, capBars: 72, depthDays: 365 },
  '4h': { windowBars: 18, capBars: 60, depthDays: 365 }
};

export const FEATURE_NAMES = [
  'spread_atr',
  'ema15_slope',
  'prev_run_mfe',
  'chop_14',
  'er_20',
  'crosses_50',
  'adx_14',
  'atr_pct',
  'atr_rank_100',
  'bb_width_rank',
  'ema200_side',
  'htf_align',
  'rsi_14',
  'range_pos_50',
  'vol_rel_20',
  'btc_ret_20'
] as const;
export type FeatureName = (typeof FEATURE_NAMES)[number];
export type Features = Record<FeatureName, number>;

export interface ModelConfig {
  /** Features used for the neighbour distance. */
  features: readonly FeatureName[];
  kMin: number;
  kMax: number;
  /** Older examples count less: weight halves every this many days. */
  halfLifeDays: number;
  /** Below this many of the coin's own completed events on a side, only the pooled model is used. */
  minOwnEvents: number;
  /** The coin's own share of the forecast is N / (N + poolPrior). */
  poolPrior: number;
}

export const DEFAULT_MODEL: ModelConfig = {
  features: ['atr_pct', 'spread_atr', 'chop_14', 'crosses_50', 'htf_align', 'btc_ret_20'],
  kMin: 15,
  kMax: 40,
  halfLifeDays: 180,
  minOwnEvents: 30,
  poolPrior: 100
};

/** Choppy label until each coin learns its own cut-off. */
export const CHOP_RULES = { chopAbove: 61.8, crossesAtLeast: 4, adxBelow: 20 } as const;

/** Candles needed before the first cross can be used (EMA 200 and the 100-bar ranks need this much). */
export const FEATURE_WARMUP_BARS = 250;
