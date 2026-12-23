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
  /** Share of each forecast's weight spread over every past cross; the rest goes to the k nearest. */
  uniformShare: number;
  /** Widens (above 1) or narrows (below 1) the 25 to 75% band around the median, to keep it honest at about 50%. */
  bandScale: number;
}

export const DEFAULT_MODEL: ModelConfig = {
  features: ['atr_pct', 'spread_atr', 'chop_14', 'crosses_50', 'htf_align', 'btc_ret_20'],
  kMin: 15,
  kMax: 40,
  halfLifeDays: 180,
  minOwnEvents: 30,
  poolPrior: 100,
  uniformShare: 0.5,
  bandScale: 1
};

/** Allowed ranges of a tuned model setting (anything uploaded is checked against these before it is used). */
export const MODEL_LIMITS = {
  kMin: [5, 100],
  kMax: [5, 200],
  halfLifeDays: [7, 3650],
  minOwnEvents: [10, 1000],
  poolPrior: [0, 1000],
  uniformShare: [0, 0.9],
  bandScale: [0.25, 4]
} as const;

const FEATURE_SET = new Set<string>(FEATURE_NAMES);

/** Checks a model setting that came from outside (the weekly tuner); returns the setting or what is wrong with it. */
export function checkModelConfig(raw: unknown): { ok: true; value: ModelConfig } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, errors: ['must be an object'] };
  const r = raw as Record<string, unknown>;
  const num = (name: keyof typeof MODEL_LIMITS, integer: boolean): number => {
    const v = r[name];
    const [lo, hi] = MODEL_LIMITS[name];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi || (integer && !Number.isInteger(v))) {
      errors.push(`${name} must be ${integer ? 'a whole number' : 'a number'} from ${lo} to ${hi}`);
      return Number.NaN;
    }
    return v;
  };
  const value: ModelConfig = {
    features: [],
    kMin: num('kMin', true),
    kMax: num('kMax', true),
    halfLifeDays: num('halfLifeDays', false),
    minOwnEvents: num('minOwnEvents', true),
    poolPrior: num('poolPrior', false),
    uniformShare: num('uniformShare', false),
    bandScale: num('bandScale', false)
  };
  const f = r.features;
  if (!Array.isArray(f) || f.length < 1 || f.length > FEATURE_NAMES.length || !f.every(x => typeof x === 'string' && FEATURE_SET.has(x)) || new Set(f).size !== f.length) {
    errors.push(`features must be 1 to ${FEATURE_NAMES.length} different names from: ${FEATURE_NAMES.join(', ')}`);
  } else {
    // Kept in FEATURE_NAMES order, so the same set always gives the same key.
    value.features = FEATURE_NAMES.filter(n => f.includes(n));
  }
  if (Number.isFinite(value.kMin) && Number.isFinite(value.kMax) && value.kMin > value.kMax) errors.push('kMin must not be above kMax');
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

/** A short stable key of a model setting (a changed setting starts the walk-forward test again). */
export const modelConfigKey = (c: ModelConfig): string =>
  [c.features.join('+'), c.kMin, c.kMax, c.halfLifeDays, c.minOwnEvents, c.poolPrior, c.uniformShare, c.bandScale].join('|');

/** Choppy label until each coin learns its own cut-off. */
export const CHOP_RULES = { chopAbove: 61.8, crossesAtLeast: 4, adxBelow: 20 } as const;

/** Candles needed before the first cross can be used (EMA 200 and the 100-bar ranks need this much). */
export const FEATURE_WARMUP_BARS = 250;
