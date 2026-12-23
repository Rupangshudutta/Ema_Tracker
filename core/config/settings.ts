// Every setting the bot uses, grouped by responsibility. Mirrors docs/SETTINGS_REFERENCE.md.
// Two kinds:
//   SYSTEM       fixed values reviewed in git (change = code review + deploy)
//   UserSettings values you change from Telegram; validated here before they are stored
// Secrets and runtime switches are read from the environment in env.ts, never from this file.

export const TIMEFRAMES = ['1m', '3m', '5m', '15m', '30m', '1h', '4h'] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];

export const TIMEFRAME_MS: Readonly<Record<Timeframe, number>> = {
  '1m': 60_000,
  '3m': 3 * 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000
};

/** Margin choices offered in Telegram, in percent (0.00% to 0.10% in 0.01% steps). */
export const MARGIN_OPTIONS_PCT = [0, 0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08, 0.09, 0.1] as const;

/** Timeframes offered for coins that join because of their volume (Settings > New coins; one is chosen). */
export const NEW_COIN_TIMEFRAMES = ['1m', '3m', '5m', '15m', '30m', '1h'] as const satisfies readonly Timeframe[];

/** What happens to a watched coin whose volume falls below the filter (Settings > Removal). */
export const REMOVAL_MODES = ['manual', 'auto'] as const;
export type RemovalMode = (typeof REMOVAL_MODES)[number];

/** Volume-filter choices offered in Telegram, in USD of 24 h turnover. */
export const VOLUME_OPTIONS_USD = [5e6, 10e6, 15e6, 20e6, 30e6, 50e6, 100e6] as const;

export const SYSTEM = {
  exchange: {
    restBase: 'https://api.india.delta.exchange',
    wsUrl: 'wss://socket.india.delta.exchange',
    userAgent: 'ema-tracker/2.0 (+https://github.com/Rupangshudutta/Ema_Tracker)',
    requestTimeoutMs: 8_000,
    maxRetries: 3,
    contractType: 'perpetual_futures'
  },
  coins: {
    maxWatchlistCoins: 16,
    universeRefreshMinutes: 15,
    /** A watched coin Delta stops trading (delisted or halted) pauses after this long; volume never pauses a coin. */
    notTradingGraceMinutes: 60,
    /** Removal Auto: a watched coin below the volume filter this long is removed (owner's choice, 2026-11-02). */
    autoRemoveAfterMinutes: 240
  },
  signal: {
    emaFast: 9,
    emaSlow: 15,
    candleHistory: 150,
    rebuildHistory: 1000
  },
  realtime: {
    channel: 'v2/ticker',
    /** Delta sends a heartbeat every 30 s once enabled, so 35 s of silence means the connection is dead (Delta docs). */
    feedStaleSeconds: 35,
    /** Waits before reconnecting after 0, 1, 2... quick drops in a row. Delta allows 150 connections per IP per 5 min and asks for 5 to 10 min after a refusal. */
    reconnectDelaysSeconds: [2, 5, 15, 60, 300, 600],
    /** A connection that dies sooner than this counts as a quick drop. */
    healthyAfterSeconds: 60
  },
  timing: {
    settleSeconds: 3
  },
  links: {
    /** TradingView chart; Delta India perpetuals are DELTAIN:<symbol>.P (checked: resolves; a made-up symbol is 404). */
    tradingViewChart: 'https://www.tradingview.com/chart/',
    /** Delta Exchange India trade page: <base>/<underlying>/<symbol> (india.delta.exchange redirects here). */
    deltaTrade: 'https://www.delta.exchange/app/futures/trade',
    /**
     * Delta's own app link (AppsFlyer OneLink, template DIpL, from Delta's marketing posts). Its assetlinks.json names
     * the Delta India Android app (com.deltaexchangeindia), so Android should open the installed app straight from it
     * (assetlinks.json checked 2026-11-02, on-phone test pending; delta.exchange itself declares no app links).
     * Alerts use it directly rather than through a redirect of ours: Android only hands a link to an app when the
     * tapped link itself belongs to the app.
     */
    deltaAppLink: 'https://deltaexchange.onelink.me/DIpL',
    /** Timeframe charts open on when no alert timeframe applies (the coin picker). */
    defaultChartTimeframe: '15m' as Timeframe
  },
  market: {
    /** Coins per list in Top gainers, Top losers and Highest volume (as in the v1 bot). */
    topListSize: 10,
    /** Gainers and losers skip coins with less 24 h volume than this; Delta lists many near-dead coins. */
    topListMinVolumeUsd: 1_000_000
  },
  delivery: {
    digestThreshold: 4,
    lateWindowMinutes: 30,
    maxAlertAgeHours: 6,
    requestBatchSize: 40
  },
  monitoring: {
    healthPingMinutes: 5
  }
} as const;

export interface UserSettings {
  coins: {
    /** Minimum 24 h volume for a coin to join the watchlist by itself (and, with removal 'auto', to stay on it). */
    volumeThresholdUsd: number;
    /** Timeframes a newly qualifying coin starts with (the menu sets one; older stored lists may hold several). */
    defaultTimeframes: Timeframe[];
    /**
     * 'manual': a watched coin stays until the owner removes it. 'auto': a watched coin below the volume filter for
     * SYSTEM.coins.autoRemoveAfterMinutes is removed, and joins again by itself when it is back above the filter.
     */
    removal: RemovalMode;
    /** Coins above the volume filter join the watchlist by themselves (Settings > Auto add; owner's toggle, 2026-12-22). */
    autoAdd: boolean;
  };
  signal: {
    /** How far EMA 9 must pass EMA 15, in percent, for every coin, timeframe and alert type. */
    marginPct: number;
  };
  realtime: {
    /**
     * Send REALTIME alerts to Telegram (owner's switch, 2026-12-23). Off: realtime crosses are still worked out (so
     * confirmed alerts and the forecast are unaffected), but no REALTIME alert, REALTIME CANCELLED note or NOT CONFIRMED
     * follow-up is sent.
     */
    alerts: boolean;
    /** Send a note when a realtime cross undoes itself before the candle closes. */
    cancelNotes: boolean;
  };
  delivery: {
    /** Epoch ms until which all alerts are paused, or null. */
    pausedUntil: number | null;
  };
  monitoring: {
    /** Local time of the daily report, HH:MM. */
    dailyReportTime: string;
    /** IANA time zone for the daily report. */
    timeZone: string;
  };
  /** The forecast feature (issue #4). Everything is off until the owner turns Forecast on. */
  forecast: ForecastSettings;
}

export interface ForecastSettings {
  /** On: backfill history, train and forecast for every watched coin and timeframe. Off: all forecast work stops. */
  enabled: boolean;
  /** Choppy-market alerts (confirmed and realtime) are not sent; they are still recorded and scored. */
  hideChoppy: boolean;
  /** Also forecast realtime alerts (off: CONFIRMED alerts only). */
  realtime: boolean;
  /** Fixed-window length in bars per timeframe, only where it differs from the default (control panel). */
  windowBars: Partial<Record<Timeframe, number>>;
  /** Models switched off in the control panel, as "SYMBOL|timeframe". */
  disabled: string[];
  /**
   * Use the neural network on top of the forecast where the weekly job uploaded one that passed its test (off by
   * default; timeframes without one keep the plain forecast).
   */
  neural: boolean;
}

/** Longest fixed window the control panel accepts, in bars. */
export const MAX_FORECAST_WINDOW_BARS = 300;

export const DEFAULT_FORECAST_SETTINGS: ForecastSettings = { enabled: false, hideChoppy: false, realtime: false, windowBars: {}, disabled: [], neural: false };

export const DEFAULT_USER_SETTINGS: UserSettings = {
  coins: { volumeThresholdUsd: 10e6, defaultTimeframes: ['15m'], removal: 'manual', autoAdd: true },
  signal: { marginPct: 0.05 },
  realtime: { alerts: true, cancelNotes: true },
  delivery: { pausedUntil: null },
  monitoring: { dailyReportTime: '09:00', timeZone: 'Asia/Kolkata' },
  forecast: DEFAULT_FORECAST_SETTINGS
};

const isDefaultForecast = (f: ForecastSettings): boolean => !f.enabled && !f.hideChoppy && !f.realtime && !f.neural && !Object.keys(f.windowBars).length && !f.disabled.length;

/**
 * Settings as written to the database and sent to the other runtime. coins.removal is left out while it is 'manual'
 * (a missing value means Manual), because code from before 2026-11-02 rejects unknown keys: a rollback, or a Docker
 * spare not yet rebuilt, then keeps the owner's settings as long as Removal is Manual.
 */
export function storedSettings(s: UserSettings): Record<string, unknown> {
  // The same applies to the forecast settings (2026-12-22): coins.autoAdd is left out while it is on, and the forecast
  // group while it holds only defaults, so older code keeps working until the owner changes one of them.
  const coins: Partial<UserSettings['coins']> = { ...s.coins };
  if (s.coins.removal === 'manual') delete coins.removal;
  if (s.coins.autoAdd) delete coins.autoAdd;
  // realtime.alerts (2026-12-23) likewise: left out while it is on.
  const realtime: Partial<UserSettings['realtime']> = { ...s.realtime };
  if (s.realtime.alerts) delete realtime.alerts;
  const out: Record<string, unknown> = { ...s, coins, realtime };
  // forecast.neural (2026-12-23) likewise: left out while it is off.
  const forecast: Partial<ForecastSettings> = { ...s.forecast };
  if (!s.forecast.neural) delete forecast.neural;
  out.forecast = forecast;
  if (isDefaultForecast(s.forecast)) delete out.forecast;
  return out;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** The list element equal to v (within float noise), so stored values are always the exact canonical option. */
const canonical = (v: unknown, list: readonly number[]): number | undefined => (typeof v === 'number' ? list.find(x => Math.abs(x - v) < 1e-9) : undefined);

export function isTimeframe(v: unknown): v is Timeframe {
  return typeof v === 'string' && (TIMEFRAMES as readonly string[]).includes(v);
}

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates stored or incoming settings. Unknown keys are rejected, missing groups fall back to defaults,
 * and every invalid field is reported by path so a bad value is never silently replaced.
 */
export function validateUserSettings(input: unknown): ValidationResult<UserSettings> {
  if (!isRecord(input)) return { ok: false, errors: ['settings must be an object'] };
  const errors: string[] = [];
  const known: Record<keyof UserSettings, readonly string[]> = {
    coins: ['volumeThresholdUsd', 'defaultTimeframes', 'removal', 'autoAdd'],
    signal: ['marginPct'],
    realtime: ['alerts', 'cancelNotes'],
    delivery: ['pausedUntil'],
    monitoring: ['dailyReportTime', 'timeZone'],
    forecast: ['enabled', 'hideChoppy', 'realtime', 'windowBars', 'disabled', 'neural']
  };
  for (const key of Object.keys(input)) if (!Object.hasOwn(known, key)) errors.push(`unknown group: ${key}`);
  const group = (name: keyof UserSettings): Record<string, unknown> => {
    const g = input[name];
    if (g === undefined) return {};
    if (!isRecord(g)) {
      errors.push(`${name} must be an object`);
      return {};
    }
    for (const k of Object.keys(g)) if (!known[name].includes(k)) errors.push(`unknown setting: ${name}.${k}`);
    return g;
  };
  const d = DEFAULT_USER_SETTINGS;
  const coins = group('coins');
  const signal = group('signal');
  const realtime = group('realtime');
  const delivery = group('delivery');
  const monitoring = group('monitoring');
  const forecast = group('forecast');

  const volume = canonical(coins.volumeThresholdUsd ?? d.coins.volumeThresholdUsd, VOLUME_OPTIONS_USD);
  if (volume === undefined) errors.push(`coins.volumeThresholdUsd must be one of ${VOLUME_OPTIONS_USD.join(', ')}`);

  const tfs = coins.defaultTimeframes ?? d.coins.defaultTimeframes;
  const tfList = Array.isArray(tfs) ? tfs : [];
  if (!Array.isArray(tfs) || !tfList.length || !tfList.every(isTimeframe) || new Set(tfList).size !== tfList.length) {
    errors.push(`coins.defaultTimeframes must be one or more distinct values from ${TIMEFRAMES.join(', ')}`);
  }

  const removal = coins.removal ?? d.coins.removal;
  if (!(REMOVAL_MODES as readonly unknown[]).includes(removal)) errors.push(`coins.removal must be one of ${REMOVAL_MODES.join(', ')}`);

  const margin = canonical(signal.marginPct ?? d.signal.marginPct, MARGIN_OPTIONS_PCT);
  if (margin === undefined) errors.push(`signal.marginPct must be one of ${MARGIN_OPTIONS_PCT.join(', ')}`);

  const cancelNotes = realtime.cancelNotes ?? d.realtime.cancelNotes;
  if (typeof cancelNotes !== 'boolean') errors.push('realtime.cancelNotes must be true or false');

  const realtimeAlerts = realtime.alerts ?? d.realtime.alerts;
  if (typeof realtimeAlerts !== 'boolean') errors.push('realtime.alerts must be true or false');

  const pausedUntil = delivery.pausedUntil === undefined ? d.delivery.pausedUntil : delivery.pausedUntil;
  if (pausedUntil !== null && !(typeof pausedUntil === 'number' && Number.isInteger(pausedUntil) && pausedUntil > 0)) {
    errors.push('delivery.pausedUntil must be null or epoch milliseconds');
  }

  const reportTime = monitoring.dailyReportTime ?? d.monitoring.dailyReportTime;
  if (typeof reportTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(reportTime)) errors.push('monitoring.dailyReportTime must be HH:MM');

  const tz = monitoring.timeZone ?? d.monitoring.timeZone;
  if (typeof tz !== 'string' || !validTimeZone(tz)) errors.push('monitoring.timeZone must be an IANA time zone such as Asia/Kolkata');

  const autoAdd = coins.autoAdd ?? d.coins.autoAdd;
  if (typeof autoAdd !== 'boolean') errors.push('coins.autoAdd must be true or false');

  const fd = d.forecast;
  const fBool = (name: 'enabled' | 'hideChoppy' | 'realtime' | 'neural'): boolean => {
    const v = forecast[name] ?? fd[name];
    if (typeof v !== 'boolean') errors.push(`forecast.${name} must be true or false`);
    return v === true;
  };
  const enabled = fBool('enabled');
  const hideChoppy = fBool('hideChoppy');
  const realtimeForecast = fBool('realtime');
  const neural = fBool('neural');
  const windowBars: Partial<Record<Timeframe, number>> = {};
  const wb = forecast.windowBars ?? {};
  if (!isRecord(wb)) errors.push('forecast.windowBars must be an object');
  else {
    for (const [tf, bars] of Object.entries(wb)) {
      if (!isTimeframe(tf)) errors.push(`forecast.windowBars: unknown timeframe ${tf}`);
      else if (!(typeof bars === 'number' && Number.isInteger(bars) && bars >= 1 && bars <= MAX_FORECAST_WINDOW_BARS)) errors.push(`forecast.windowBars.${tf} must be a whole number from 1 to ${MAX_FORECAST_WINDOW_BARS}`);
      else windowBars[tf] = bars;
    }
  }
  const disabledIn = forecast.disabled ?? [];
  const disabled = Array.isArray(disabledIn) ? disabledIn : [];
  if (!Array.isArray(disabledIn) || !disabled.every(k => typeof k === 'string' && /^[A-Z0-9_.-]{1,40}\|(1m|3m|5m|15m|30m|1h|4h)$/.test(k))) {
    errors.push('forecast.disabled must be a list of "SYMBOL|timeframe" keys');
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      coins: { volumeThresholdUsd: volume!, defaultTimeframes: [...(tfList as Timeframe[])].sort((a, b) => TIMEFRAME_MS[a] - TIMEFRAME_MS[b]), removal: removal as RemovalMode, autoAdd: autoAdd as boolean },
      signal: { marginPct: margin! },
      realtime: { alerts: realtimeAlerts as boolean, cancelNotes: cancelNotes as boolean },
      delivery: { pausedUntil: pausedUntil as number | null },
      monitoring: { dailyReportTime: reportTime as string, timeZone: tz as string },
      forecast: { enabled, hideChoppy, realtime: realtimeForecast, windowBars, disabled: [...new Set(disabled as string[])].sort(), neural }
    }
  };
}
