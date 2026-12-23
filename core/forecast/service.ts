// The forecast job inside the engine (issue #4). It never sends alerts itself and never delays them:
//   - at a candle close the engine hands it the closed candles and the confirmed crosses (recordClose)
//   - after the alerts have gone out it makes the forecasts for those crosses (makeForecasts)
//   - every minute, in the calls left over, it loads history, replays old crosses, measures finished runs, scores
//     forecasts and tests each model (step)
// Everything is stored in the fc_* tables, so a restart carries on where it stopped.
import { isTimeframe, SYSTEM, TIMEFRAME_MS, TIMEFRAMES, type Timeframe, type UserSettings } from '../config/settings.ts';
import type { Candle } from '../domain/candles.ts';
import type { Direction, EmaPair } from '../domain/signal.ts';
import type { DeltaClient } from '../exchange/delta.ts';
import { checkModelConfig, DEFAULT_MODEL, FEATURE_WARMUP_BARS, FORECAST_RULES, modelConfigKey, type Features, type ModelConfig } from './config.ts';
import { buildEvents } from './dataset.ts';
import { eventId, ForecastDb, readyAfterBars, type SeriesRow, type StoredEvent, type StoredLabels } from './db.ts';
import { confidenceOf, emptySums, evaluateSlice, rangeLoss, summarise, testStart, type Confidence, type WalkForwardResult, type WalkForwardSums } from './evaluate.ts';
import { contiguousSegments, labelCross, replayCrosses, runMfe } from './events.ts';
import { sidewaysBox } from './chop.ts';
import { featuresAt, seriesIndicators } from './features.ts';
import { adx, choppiness } from './indicators.ts';
import { forecast, type Forecast, type LabeledEvent, type Range } from './model.ts';
import { checkNnModel, correctForecast, type NnModel } from './nn.ts';
import { csvRow, renderForecast, type ChopInfo } from './render.ts';

const DAY_MS = 86_400_000;
/** Market-wide feature: BTC on the same timeframe. */
export const BTC_SYMBOL = 'BTCUSD';
/**
 * Candles read before a cross to compute its features, live and in replay alike. EMA 200 needs far more than its 200
 * to forget its seed: with 320 (the old value) its side differed from a long history's on about 3% of crosses; with
 * 900 the seed's weight is under 0.1% and live and replay agree (test/forecast-service.test.ts).
 */
const FEATURE_CANDLES = 900;
const PAGE = 1998;
/** Replay works through this many candles of history per slice. */
const REPLAY_SLICE = 500;
/** Own events used for a forecast (newest), and pooled events from other coins. */
const OWN_LIMIT = 500;
const POOL_LIMIT = 200;
/** Events tested per evaluation slice, at most this many per side, and how often a model is tested again. */
const EVAL_SLICE = 1;
const EVAL_MAX_TESTS = 150;
const EVAL_EVERY_MS = 7 * DAY_MS;
/** Loaded event lists are reused for this long (a forecast does not need the run that finished a minute ago). */
const CACHE_MS = 15 * 60_000;
/** The control panel's run counts are read again at most this often. */
const COUNTS_CACHE_MS = 10 * 60_000;
/** Candle history of coins that have not been watched for this long is deleted (their events stay). */
const PRUNE_AFTER_MS = 180 * DAY_MS;
/**
 * How replayed runs are built. Raise it when that changes, and every series is replayed once to refresh its stored
 * runs. 2 (2026-12-23): sideways-box flag, prev_run_mfe from candles, 900 warm-up candles.
 */
export const REPLAY_VERSION = 2;
/** Live crosses older than this get no forecast any more (the alert is long gone). */
const FORECAST_WITHIN_MS = 30 * 60_000;

export const modelKey = (symbol: string, tf: Timeframe): string => `${symbol}|${tf}`;

/** A model setting found by the weekly tuner for one timeframe (scripts/forecast-tune.ts), with what it scored. */
export interface TunedModel {
  config: ModelConfig;
  /** When the tuner ran, and the margin its crosses were replayed at (another margin means other crosses). */
  tunedAt: number;
  margin: number;
  metrics: { events: number; tested: number; gain: number; coverage: number; rank: number | null; loss: number; currentLoss: number };
}

/** One timeframe's setting as the control panel shows it. */
export interface TuningStatus {
  timeframe: Timeframe;
  tuned: boolean;
  /** False when the tuned setting was made at another margin (the default is used until the next tuning). */
  active: boolean;
  tunedAt: number | null;
  metrics: TunedModel['metrics'] | null;
  config: ModelConfig;
}

/** The weekly job's neural network for one timeframe (scripts/nn-experiment.ts --apply), with what it scored. */
export interface NeuralModel {
  model: NnModel;
  /** Share of the network's correction used on this timeframe (0 to 1). */
  blend: number;
  trainedAt: number;
  margin: number;
  metrics: { events: number; tested: number; months: number; gain: number; coverage: number; rank: number | null };
}

/** One timeframe's network as the control panel shows it. */
export interface NeuralStatus {
  timeframe: Timeframe;
  trained: boolean;
  /** False when the network was trained at another margin (the plain forecast is used until the next run). */
  active: boolean;
  trainedAt: number | null;
  blend: number | null;
  metrics: NeuralModel['metrics'] | null;
}

/** What a network upload must show before the Worker uses it (the plan's gate; the weekly job checks the same). */
export const NEURAL_GATE = { minGain: 0.03, minTested: 300, minMonths: 3, coverage: [0.4, 0.6] } as const;

/** Most crosses one download page may hold. */
export const EXPORT_MAX = 1000;
const DEFAULT_KEY = modelConfigKey(DEFAULT_MODEL);
export const windowBarsFor = (s: UserSettings, tf: Timeframe): number => s.forecast.windowBars[tf] ?? FORECAST_RULES[tf].windowBars;

export interface CloseCross {
  candleStart: number;
  direction: Direction;
  close: number;
  /** The alert was not sent (Hide choppy alerts). The cross is still learned from and its forecast still scored. */
  hidden: boolean;
  /** The sideways reading at this cross's own candle (else the close's reading is used). */
  chop?: ChopInfo | null;
}

export interface ForecastNote {
  eventId: string;
  symbol: string;
  timeframe: Timeframe;
  direction: Direction;
  candleStart: number;
  hidden: boolean;
  html: string;
}

interface SideEval {
  /** Next test index, and how many completed events the test was started with. */
  next: number;
  total: number;
  sums: WalkForwardSums;
  result: WalkForwardResult | null;
}

interface EvalState {
  startedAt: number;
  margin: number;
  /** Key of the model setting the test runs with (absent in older state = the default setting). */
  cfg?: string;
  up: SideEval | null;
  down: SideEval | null;
  /** The last finished test of each side (kept while a new one runs). */
  last: { up: WalkForwardResult | null; down: WalkForwardResult | null };
}

export interface ModelStatus {
  symbol: string;
  timeframe: Timeframe;
  watched: boolean;
  on: boolean;
  /** 0 to 1: history loaded, crosses replayed, test done. */
  history: number;
  replay: number;
  tested: number;
  stage: 'waiting' | 'loading history' | 'replaying' | 'testing' | 'ready';
  candles: number;
  events: { up: number; down: number; open: number };
  confidence: { up: Confidence | null; down: Confidence | null };
  coverage: number | null;
  improvement: number | null;
  recent: { n: number; inside: number };
  lastForecastAt: number | null;
  windowBars: number;
}

/** What one model learned from its finished runs on one side (percent of entry; bars of its timeframe). */
export interface RunStats {
  runs: number;
  maxRun: Range;
  windowClose: number;
  runBars: number;
  /** Share of runs that reached +1% in the cross direction, and share that hit the length cap. */
  reach1: number;
  capped: number;
}

/** The detail view of one model in the control panel: the real data behind its card. */
export interface ModelDetail {
  model: ModelStatus;
  history: { firstStart: number | null; lastStart: number | null; candles: number; depthDays: number; wantedFrom: number | null; done: boolean; btcReady: boolean };
  replay: { replayedTo: number | null; marginPct: number | null; windowBars: number | null; done: { up: number; down: number }; open: number; stopped: number; choppy: number; replayed: number; live: number };
  learned: { up: RunStats | null; down: RunStats | null };
  test: { startedAt: number | null; up: SideTest; down: SideTest };
  recentRuns: { candleStart: number; direction: Direction; source: 'replay' | 'live'; status: 'open' | 'done' | 'stopped'; choppy: boolean; hidden: boolean; maxRun: number | null; windowClose: number | null; runBars: number | null; runCapped: boolean }[];
  forecasts: { candleStart: number; createdAt: number; direction: Direction; kind: string; confidence: string; choppy: boolean; hidden: boolean; maxRun: Range | null; windowClose: number | null; runBars: number | null; scoredAt: number | null; actualMaxRun: number | null; actualWindowClose: number | null; inside: boolean | null }[];
}

export interface SideTest {
  /** 0 to 1 for the test under way (1 when finished), the runs it tests and the runs the side had. */
  progress: number;
  tests: number;
  runs: number;
  /** The last finished test of this side. */
  result: WalkForwardResult | null;
}

export interface StepReport {
  calls: number;
  labelled: number;
  pages: number;
  replayed: number;
  tested: number;
}

/**
 * Choppy-market reading at the newest closed candle, for the alert label. It runs in the alert's own run, so it
 * computes only what the label needs: the sideways box (core/forecast/chop.ts, which decides the label) and, as
 * information, Choppiness, ADX and the crosses of the last 50 candles.
 */
export function chopInfo(candles: readonly Candle[], tf: Timeframe, pair: EmaPair, marginPct: number): ChopInfo | null {
  if (candles.length < 60) return null;
  const tail = candles.slice(-SYSTEM.signal.candleHistory);
  const i = tail.length - 1;
  const chop = choppiness(tail, 14)[i]!;
  const adxNow = adx(tail, 14).adx[i]!;
  const crosses = replayCrosses(tail, pair, marginPct).filter(c => c.index > i - 50 && c.index < i).length;
  const box = sidewaysBox(tail, tf);
  return { choppy: box !== null, box, chop, adx: adxNow, crosses50: crosses };
}

const parseEval = (json: string | null): EvalState | null => {
  if (!json) return null;
  try {
    return JSON.parse(json) as EvalState;
  } catch {
    return null;
  }
};

const safeJson = <T>(text: string | null): T | null => {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

/** A stored or uploaded tuned setting, checked; null when any part is wrong. */
function parseTuned(v: unknown): TunedModel | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  const c = checkModelConfig(r.config);
  const m = r.metrics as Record<string, unknown> | null | undefined;
  const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
  if (!c.ok || !num(r.tunedAt) || !num(r.margin) || typeof m !== 'object' || m === null) return null;
  if (![m.events, m.tested, m.gain, m.coverage, m.loss, m.currentLoss].every(num)) return null;
  const rank = num(m.rank) ? m.rank : null;
  return {
    config: c.value,
    tunedAt: r.tunedAt,
    margin: r.margin,
    metrics: { events: m.events as number, tested: m.tested as number, gain: m.gain as number, coverage: m.coverage as number, rank, loss: m.loss as number, currentLoss: m.currentLoss as number }
  };
}

/** A stored or uploaded network, checked; null with the reasons when any part is wrong or it misses the gate. */
function parseNeural(v: unknown): { ok: true; value: NeuralModel } | { ok: false; errors: string[] } {
  if (typeof v !== 'object' || v === null) return { ok: false, errors: ['must be an object'] };
  const r = v as Record<string, unknown>;
  const errors: string[] = [];
  const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
  const model = checkNnModel(r.model);
  if (!model.ok) errors.push(...model.errors);
  if (!num(r.blend) || r.blend <= 0 || r.blend > 1) errors.push('blend must be above 0 and at most 1');
  if (!num(r.trainedAt) || !num(r.margin)) errors.push('trainedAt and margin must be numbers');
  const m = r.metrics as Record<string, unknown> | null | undefined;
  if (typeof m !== 'object' || m === null || ![m.events, m.tested, m.months, m.gain, m.coverage].every(num)) errors.push('metrics must be numbers (events, tested, months, gain, coverage)');
  else {
    const g = NEURAL_GATE;
    if ((m.gain as number) < g.minGain || (m.tested as number) < g.minTested || (m.months as number) < g.minMonths || (m.coverage as number) < g.coverage[0] || (m.coverage as number) > g.coverage[1]) {
      errors.push(`metrics miss the gate (gain ${g.minGain * 100}%+, ${g.minTested}+ tested, ${g.minMonths}+ months, band ${g.coverage[0] * 100} to ${g.coverage[1] * 100}%)`);
    }
  }
  if (errors.length || !model.ok) return { ok: false, errors };
  const mm = m as Record<string, number>;
  return {
    ok: true,
    value: {
      model: model.value,
      blend: r.blend as number,
      trainedAt: r.trainedAt as number,
      margin: r.margin as number,
      metrics: { events: mm.events!, tested: mm.tested!, months: mm.months!, gain: mm.gain!, coverage: mm.coverage!, rank: num(mm.rank) ? mm.rank : null }
    }
  };
}

const quantile = (sorted: readonly number[], q: number): number => {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  return sorted[lo]! + (sorted[Math.ceil(pos)]! - sorted[lo]!) * (pos - lo);
};

/** Plain summary of finished runs (no model): what the coin's crosses on this side actually did. */
function runStats(events: readonly LabeledEvent[]): RunStats | null {
  if (!events.length) return null;
  const sorted = (pick: (e: LabeledEvent) => number): number[] => events.map(pick).filter(Number.isFinite).sort((a, b) => a - b);
  const maxRun = sorted(e => e.labels.mfePct);
  return {
    runs: events.length,
    maxRun: { p25: quantile(maxRun, 0.25), p50: quantile(maxRun, 0.5), p75: quantile(maxRun, 0.75) },
    windowClose: quantile(sorted(e => e.labels.windowClosePct), 0.5),
    runBars: quantile(sorted(e => e.labels.runBars), 0.5),
    reach1: events.filter(e => e.labels.mfePct >= 1).length / events.length,
    capped: events.filter(e => e.labels.runCapped).length / events.length
  };
}

const closedOnly = (candles: readonly Candle[], tf: Timeframe, now: number): Candle[] => candles.filter(c => Number.isFinite(c.start) && c.close > 0 && c.start + TIMEFRAME_MS[tf] <= now);

export class ForecastService {
  readonly db: ForecastDb;
  private readonly pair: EmaPair;
  private readonly print: (line: string) => void;
  /** Rotates the heavy work between series so each gets its turn. */
  private cursor = 0;
  /** Alternates history pieces with model pieces (replay, test). */
  private turn = 0;
  private eventCountsCache: { at: number; rows: ReturnType<ForecastDb['eventCounts']> } | null = null;
  /** Candle closes waiting to be stored, and crosses waiting for their features (one per run, after the alerts). */
  private closes: { symbol: string; tf: Timeframe; candles: Candle[]; crosses: readonly CloseCross[]; marginPct: number; chop: ChopInfo | null }[] = [];
  private pending: { symbol: string; tf: Timeframe; cross: CloseCross; marginPct: number; chop: ChopInfo | null }[] = [];
  /** The alert's sideways reading (with its box) by event, until the forecast reply quotes it (memory only). */
  private alertChop = new Map<string, ChopInfo>();
  /** Event lists for forecasts and tests, so each run reads the database little (free plan: 10 ms of CPU a run). */
  private cache = new Map<string, { at: number; events: LabeledEvent[] }>();
  /** Series with runs still being measured (read every 15 min: the query scans the open runs). */
  private openKeys = new Set<string>();
  private openSeriesAt = 0;
  /** Last top-up of each series that gets no live candles (at most one per candle). */
  private toppedAt = new Map<string, number>();
  /** Tuned settings by timeframe, read once from storage and replaced when the tuner uploads. */
  private tunedCache: Partial<Record<Timeframe, TunedModel>> | null = null;
  /** Networks by timeframe, each read from storage the first time it is needed (null = none stored). */
  private neuralCache = new Map<Timeframe, NeuralModel | null>();
  /** The summary of the stored networks for the control panel. */
  private neuralIndexCache: Partial<Record<Timeframe, Omit<NeuralModel, 'model'>>> | null = null;

  constructor(db: ForecastDb, pair: EmaPair, print: (line: string) => void = () => {}) {
    this.db = db;
    this.pair = pair;
    this.print = print;
  }

  // ================================================================ at a candle close (same run as the alerts)

  /**
   * Hands over the closed candles and the crosses of a close. It only queues them: storing and every computation
   * happen in the forecast's own runs, so the run that sends alerts stays as light as before.
   */
  recordClose(symbol: string, tf: Timeframe, candles: readonly Candle[], crosses: readonly CloseCross[], marginPct: number, chop: ChopInfo | null, now: number): void {
    const closed = closedOnly(candles, tf, now);
    if (!closed.length) return;
    this.closes.push({ symbol, tf, candles: closed, crosses, marginPct, chop });
    // A long stall (Telegram or Delta down for hours) must not grow memory without end: the oldest closes go, and
    // their candles come back through the gap download.
    if (this.closes.length > 400) this.closes.splice(0, this.closes.length - 400);
  }

  private storeClose(symbol: string, tf: Timeframe, closed: readonly Candle[], crosses: readonly CloseCross[], marginPct: number, chop: ChopInfo | null, now: number): void {
    this.db.putCandles(symbol, tf, closed, now);
    const row = this.seriesRow(symbol, tf, now);
    const interval = TIMEFRAME_MS[tf];
    if (row.lastStart !== null && row.lastStart < closed[0]!.start - interval) {
      // Watched again after a break: keep the old history and load only the gap (backfill stops at the old end).
      row.backfillFrom = row.lastStart;
      row.backfillDone = false;
      row.firstStart = closed[0]!.start;
      row.lastStart = closed[0]!.start;
    }
    row.firstStart = Math.min(row.firstStart ?? closed[0]!.start, closed[0]!.start);
    row.lastStart = Math.max(row.lastStart ?? 0, closed[closed.length - 1]!.start);
    row.lastWatched = now;
    this.db.saveSeries(row, now);
    for (const c of crosses) this.pending.push({ symbol, tf, cross: c, marginPct, chop: c.chop !== undefined ? c.chop : chop });
  }

  /** True while closes or crosses wait (the engine then asks for another run soon). */
  hasWork(now: number): boolean {
    return this.closes.length > 0 || this.pending.length > 0 || this.db.unforecastedLive(now - FORECAST_WITHIN_MS, 1).length > 0;
  }

  private insertLiveEvent(symbol: string, tf: Timeframe, c: CloseCross, marginPct: number, chop: ChopInfo | null, now: number): void {
    const f = this.featuresAt(symbol, tf, c.candleStart, c.direction, marginPct);
    if (!f) return; // not enough history yet; the replay finds this cross later from stored candles
    const id = eventId(symbol, tf, c.candleStart, c.direction);
    if (chop) {
      this.alertChop.set(id, chop);
      if (this.alertChop.size > 200) this.alertChop.delete(this.alertChop.keys().next().value!);
    }
    this.db.insertEvent(
      {
        id,
        symbol,
        timeframe: tf,
        direction: c.direction,
        candleStart: c.candleStart,
        entry: c.close,
        features: f,
        labels: null,
        marginPct,
        source: 'live',
        hidden: c.hidden,
        choppy: chop?.choppy ?? false,
        status: 'open',
        readyAt: c.candleStart + readyAfterBars(FORECAST_RULES[tf].capBars, FORECAST_RULES[tf].windowBars) * TIMEFRAME_MS[tf]
      },
      now
    );
  }

  /** Features of a cross from stored candles, or null when fewer than the warm-up are stored. */
  private featuresAt(symbol: string, tf: Timeframe, candleStart: number, direction: Direction, marginPct: number): Features | null {
    const candles = this.db.lastCandles(symbol, tf, FEATURE_CANDLES, candleStart);
    const seg = contiguousSegments(candles, TIMEFRAME_MS[tf]).at(-1) ?? [];
    const i = seg.length - 1;
    if (i < FEATURE_WARMUP_BARS || seg[i]!.start !== candleStart) return null;
    const crosses = replayCrosses(seg, this.pair, marginPct);
    return featuresAt(seriesIndicators(seg), i, direction, { crossIndices: crosses.map(c => c.index), prevRunMfe: this.prevRunMfe(symbol, tf, seg, crosses, candleStart, marginPct), btcRet20: this.btcRet20(tf, candleStart) });
  }

  /**
   * The previous cross's max run as it stood at this cross, exactly as buildEvents() computes it in replay (from
   * candles, so it does not wait for that run's labels, which come only after its fixed window). The previous cross
   * is found in the loaded candles, else from the stored events (an older one; its run then reached its cap).
   */
  private prevRunMfe(symbol: string, tf: Timeframe, seg: readonly Candle[], crosses: readonly { index: number; direction: Direction }[], candleStart: number, marginPct: number): number {
    const i = seg.length - 1;
    const cap = FORECAST_RULES[tf].capBars;
    const inSeg = crosses.filter(c => c.index < i).at(-1);
    if (inSeg) return runMfe(seg, inSeg.index, inSeg.direction, Math.min(i, inSeg.index + cap));
    const prev = this.db.previousEvent(symbol, tf, candleStart, marginPct);
    if (!prev) return Number.NaN;
    const interval = TIMEFRAME_MS[tf];
    const end = Math.min(candleStart, prev.candleStart + cap * interval);
    const run = contiguousSegments(this.db.candles(symbol, tf, prev.candleStart, end), interval)[0] ?? [];
    if (run[0]?.start !== prev.candleStart || run.at(-1)!.start !== end) return Number.NaN;
    return runMfe(run, 0, prev.direction, run.length - 1);
  }

  /** BTC move over the last 20 bars at `start` (closes up to two bars stale are accepted for live crosses). */
  private btcRet20(tf: Timeframe, start: number): number {
    const interval = TIMEFRAME_MS[tf];
    const btc = this.db.candles(BTC_SYMBOL, tf, start - 23 * interval, start);
    const at = (t: number): number | undefined => {
      for (let k = btc.length - 1; k >= 0; k--) if (btc[k]!.start <= t && btc[k]!.start >= t - 2 * interval) return btc[k]!.close;
      return undefined;
    };
    const now = at(start);
    const then = at(start - 20 * interval);
    return now && then ? (now / then - 1) * 100 : Number.NaN;
  }

  // ================================================================ after the alerts went out

  /**
   * One small piece of forecast work (one run's worth): the features of one waiting cross, or the forecast of one
   * recorded cross. A forecast is stored (so it is scored later) and returned as a note for the engine to send as a
   * reply to its alert; a hidden alert gets a stored forecast but the engine sends no note for it.
   */
  forecastJob(s: UserSettings, now: number): ForecastNote | null {
    if (!s.forecast.enabled) {
      this.closes = [];
      this.pending = [];
      return null;
    }
    const close = this.closes.shift();
    if (close) {
      this.storeClose(close.symbol, close.tf, close.candles, close.crosses, close.marginPct, close.chop, now);
      return null;
    }
    const next = this.pending.shift();
    if (next) {
      this.insertLiveEvent(next.symbol, next.tf, next.cross, next.marginPct, next.chop, now);
      return null;
    }
    const e = this.db.unforecastedLive(now - FORECAST_WITHIN_MS, 1)[0];
    if (!e) return null;
    if (e.candleStart + TIMEFRAME_MS[e.timeframe] < now - FORECAST_WITHIN_MS) {
      this.db.insertForecast(e.id, 'confirmed', 'late', null, now); // its alert went out long ago: no reply now
      return null;
    }
    if (s.forecast.disabled.includes(modelKey(e.symbol, e.timeframe))) {
      this.db.insertForecast(e.id, 'confirmed', 'off', null, now); // model switched off: marked so it is not retried
      return null;
    }
    // Reading the lists and forecasting go in separate runs when the lists are not in memory yet.
    if (this.warm(e.symbol, e.timeframe, e.direction, e.marginPct, now)) return null;
    const made = this.forecastFor(e.symbol, e.timeframe, e.direction, e.features, e.marginPct, now, s);
    if (!made) {
      this.db.insertForecast(e.id, 'confirmed', 'none', null, now);
      return null;
    }
    this.db.insertForecast(e.id, 'confirmed', made.confidence, { entry: e.entry, windowBars: made.windowBars, forecast: made.forecast }, now);
    // The alert's own reading (with the box) while it is in memory; after a restart only the stored flag is left.
    const chop = this.alertChop.get(e.id) ?? { choppy: e.choppy, box: null, chop: e.features.chop_14, adx: e.features.adx_14, crosses50: e.features.crosses_50 };
    this.alertChop.delete(e.id);
    return {
      eventId: e.id,
      symbol: e.symbol,
      timeframe: e.timeframe,
      direction: e.direction,
      candleStart: e.candleStart,
      hidden: e.hidden,
      html: renderForecast({ symbol: e.symbol, timeframe: e.timeframe, direction: e.direction, kind: 'confirmed', entry: e.entry, forecast: made.forecast, windowBars: made.windowBars, capBars: FORECAST_RULES[e.timeframe].capBars, confidence: made.confidence, chop, timeZone: s.monitoring.timeZone })
    };
  }

  /** Works off every waiting job at once (tests, scripts and Docker, where CPU is not limited per run). */
  makeForecasts(s: UserSettings, now: number, max = 50): ForecastNote[] {
    const out: ForecastNote[] = [];
    for (let n = 0; n < max && this.hasWork(now); n++) {
      const note = this.forecastJob(s, now);
      if (note) out.push(note);
    }
    return out;
  }

  /**
   * Forecast for a REALTIME alert (only when the owner turned realtime forecasts on). Uses the features of the last
   * closed candle, so it is rougher than a confirmed forecast; it is not stored or scored.
   */
  realtimeForecast(symbol: string, tf: Timeframe, direction: Direction, price: number, s: UserSettings, chop: ChopInfo | null, now: number): string | null {
    if (!s.forecast.enabled || !s.forecast.realtime || s.forecast.disabled.includes(modelKey(symbol, tf))) return null;
    const row = this.db.series(symbol, tf);
    if (row?.lastStart == null) return null;
    const f = this.featuresAt(symbol, tf, row.lastStart, direction, s.signal.marginPct);
    if (!f) return null;
    const made = this.forecastFor(symbol, tf, direction, f, s.signal.marginPct, now, s);
    if (!made) return null;
    return renderForecast({ symbol, timeframe: tf, direction, kind: 'realtime', entry: price, forecast: made.forecast, windowBars: made.windowBars, capBars: FORECAST_RULES[tf].capBars, confidence: made.confidence, chop, timeZone: s.monitoring.timeZone });
  }

  private forecastFor(symbol: string, tf: Timeframe, direction: Direction, x: Features, margin: number, now: number, s: UserSettings): { forecast: Forecast; confidence: Confidence; windowBars: number } | null {
    const own = this.cached(`own|${symbol}|${tf}|${direction}|${margin}`, now, () => this.db.doneEvents(symbol, tf, direction, margin, OWN_LIMIT));
    const pooled = this.cached(`pool|${symbol}|${tf}|${direction}|${margin}`, now, () => this.db.pooledEvents(tf, direction, margin, symbol, POOL_LIMIT));
    const cfg = this.modelFor(tf, margin);
    const knn = forecast(own, pooled, x, now, cfg);
    if (!knn) return null;
    const tuned = cfg !== DEFAULT_MODEL;
    // A timeframe whose network passed its test gets the network's correction while the Neural network switch is
    // on. Either way the other model's answer is kept beside it, for the daily report's comparison.
    const nn = this.neuralFor(tf, margin);
    const corrected = nn ? correctForecast(nn.model, nn.blend, knn, x, tf, direction) : null;
    const f: Forecast =
      corrected && nn && s.forecast.neural
        ? { ...corrected, model: { tuned, neural: nn.blend }, shadow: { neural: false, maxRun: knn.maxRun, reach1: knn.reach1 } }
        : { ...knn, model: { tuned, neural: null }, ...(corrected ? { shadow: { neural: true, maxRun: corrected.maxRun, reach1: corrected.reach1 } } : {}) };
    return { forecast: f, confidence: this.confidence(symbol, tf, direction), windowBars: windowBarsFor(s, tf) };
  }

  /** Loads the event lists of one model into memory; true when it had to (that was this run's work). */
  private warm(symbol: string, tf: Timeframe, direction: Direction, margin: number, now: number): boolean {
    const keys = [`own|${symbol}|${tf}|${direction}|${margin}`, `pool|${symbol}|${tf}|${direction}|${margin}`];
    const cold = keys.some(k => {
      const hit = this.cache.get(k);
      return !hit || now - hit.at >= CACHE_MS;
    });
    if (!cold) return false;
    this.cached(keys[0]!, now, () => this.db.doneEvents(symbol, tf, direction, margin, OWN_LIMIT));
    this.cached(keys[1]!, now, () => this.db.pooledEvents(tf, direction, margin, symbol, POOL_LIMIT));
    return true;
  }

  private cached(key: string, now: number, load: () => LabeledEvent[]): LabeledEvent[] {
    const hit = this.cache.get(key);
    if (hit && now - hit.at < CACHE_MS) return hit.events;
    const events = load();
    this.cache.set(key, { at: now, events });
    return events;
  }

  private confidence(symbol: string, tf: Timeframe, direction: Direction): Confidence {
    const ev = parseEval(this.db.series(symbol, tf)?.evalJson ?? null);
    const r = ev?.last[direction] ?? null;
    return r ? confidenceOf(r) : 'low';
  }

  // ================================================================ background work, every minute

  /**
   * Background work within `maxCalls` Delta calls: finished runs are measured and scored, then `units` small pieces
   * of the rest (one page of history, one replay slice or one model test each). On Cloudflare's free plan this is
   * one piece a minute, in a run of its own (10 ms of CPU a run); Docker does more.
   */
  async step(client: DeltaClient, watched: ReadonlyMap<string, readonly Timeframe[]>, s: UserSettings, now: number, maxCalls: number, units = 1): Promise<StepReport> {
    const report: StepReport = { calls: 0, labelled: 0, pages: 0, replayed: 0, tested: 0 };
    if (!s.forecast.enabled) return report;
    const margin = s.signal.marginPct;

    // Series rows for everything watched, plus BTC on each watched timeframe (the market feature).
    const wanted: { symbol: string; tf: Timeframe }[] = [];
    const tfs = new Set<Timeframe>();
    for (const [symbol, list] of watched) {
      for (const tf of list) {
        if (s.forecast.disabled.includes(modelKey(symbol, tf))) continue;
        wanted.push({ symbol, tf });
        if (symbol !== BTC_SYMBOL) tfs.add(tf);
      }
    }
    // BTC's history is kept for the coins' market feature even when its own model is switched off.
    for (const tf of tfs) if (!wanted.some(w => w.symbol === BTC_SYMBOL && w.tf === tf)) wanted.push({ symbol: BTC_SYMBOL, tf });
    const known = new Map(this.db.allSeries().map(r => [modelKey(r.symbol, r.timeframe), r]));
    const rows: SeriesRow[] = [];
    for (const w of wanted) {
      let row = known.get(modelKey(w.symbol, w.tf));
      if (!row) row = this.seriesRow(w.symbol, w.tf, now);
      if (row.lastWatched < now - 60 * 60_000) {
        row.lastWatched = now;
        this.db.saveSeries(row, now);
      }
      rows.push(row);
    }

    // Once after an update that changes how replayed runs are built, every series is replayed again (the stored
    // runs are refreshed in place, nothing is deleted).
    if (this.db.replayVersion() !== REPLAY_VERSION) {
      for (const r of this.db.allSeries()) {
        r.replayTo = null;
        this.db.saveSeries(r, now);
      }
      this.db.setReplayVersion(REPLAY_VERSION);
      for (const r of rows) r.replayTo = null;
    }

    report.labelled = this.labelPass(s, now, 5);

    // Series that get no live candles are kept current first (one small call each, every candle at most):
    // BTC for the market feature, and coins that left the list while runs of theirs are still being measured.
    const liveFed = (r: { symbol: string; timeframe: Timeframe }): boolean => watched.get(r.symbol)?.includes(r.timeframe) ?? false;
    if (now - this.openSeriesAt >= 15 * 60_000) {
      this.openSeriesAt = now;
      this.openKeys = new Set(this.db.openSeries().map(o => modelKey(o.symbol, o.timeframe as Timeframe)));
    }
    const openKeys = this.openKeys;
    const quiet = [...rows.filter(r => r.symbol === BTC_SYMBOL), ...[...known.values()].filter(r => openKeys.has(modelKey(r.symbol, r.timeframe)))].filter(r => !liveFed(r) && r.backfillDone);
    let topUps = 0;
    for (const r of quiet) {
      const interval = TIMEFRAME_MS[r.timeframe];
      const key = modelKey(r.symbol, r.timeframe);
      if (topUps >= 2 || report.calls >= maxCalls) break;
      if ((r.lastStart ?? 0) >= now - 2 * interval || now - (this.toppedAt.get(key) ?? 0) < interval) continue;
      this.toppedAt.set(key, now);
      report.calls++;
      topUps++;
      await this.topUp(client, r, now);
    }

    // History is loaded BTC first (the market feature of every model on that timeframe).
    const btcReady = (tf: Timeframe): boolean => rows.find(r => r.symbol === BTC_SYMBOL && r.timeframe === tf)?.backfillDone ?? true;
    const history = async (): Promise<boolean> => {
      const back = [...rows].sort((a, b) => Number(b.symbol === BTC_SYMBOL) - Number(a.symbol === BTC_SYMBOL)).find(r => !r.backfillDone);
      if (!back || report.calls >= maxCalls) return false;
      report.calls++;
      if (await this.backfillPage(client, back, now)) report.pages++;
      return true;
    };
    for (let u = 0; u < units; u++) {
      // History pieces and model pieces (replay, then test) take turns, so a model whose history is in is not held up
      // by other coins' history (a year of 15m candles takes a while to load), and no history waits for tests.
      const historyTurn = this.turn++ % 2 === 0;
      if (historyTurn && (await history())) continue;
      if (this.modelWork(rows, watched, btcReady, margin, s, now, report)) continue;
      if (!historyTurn && (await history())) continue;
      break;
    }
    return report;
  }

  /** One piece of model work: a replay slice, else a slice of a model test. False when there was none to do. */
  private modelWork(rows: readonly SeriesRow[], watched: ReadonlyMap<string, readonly Timeframe[]>, btcReady: (tf: Timeframe) => boolean, margin: number, s: UserSettings, now: number, report: StepReport): boolean {
    // Replay old crosses into events, then test the models, taking the series in turn. A model waits for BTC's
    // history on its timeframe (its market feature). BTC is a model too when you watch it; otherwise its rows only
    // feed the market feature.
    const isModel = (r: SeriesRow): boolean => r.symbol !== BTC_SYMBOL || ((watched.get(BTC_SYMBOL)?.includes(r.timeframe) ?? false) && !s.forecast.disabled.includes(modelKey(BTC_SYMBOL, r.timeframe)));
    const models = rows.filter(r => r.backfillDone && btcReady(r.timeframe) && isModel(r));
    let worked = false;
    for (let n = 0; n < models.length && !worked; n++) {
      if (this.replaySlice(models[(this.cursor + n) % models.length]!, s, now)) {
        report.replayed++;
        worked = true;
      }
    }
    // A test under way is finished before another starts (its lists stay in memory only while it runs).
    const inProgress = (r: SeriesRow): boolean => {
      const ev = parseEval(r.evalJson);
      return ev !== null && !(ev.up?.result && ev.down?.result);
    };
    const order = [...models.filter(inProgress), ...models.map((_, n) => models[(this.cursor + n) % models.length]!)];
    for (let n = 0; n < order.length && !worked; n++) {
      const t = this.evalSlice(order[n]!, margin, now);
      if (t > 0) {
        report.tested += t;
        worked = true;
      }
    }
    this.cursor++;
    return worked;
  }

  /** Daily: candle history of coins gone for 180 days is deleted, and history older than the depth is trimmed. */
  prune(now: number): void {
    this.db.pruneUnwatched(now - PRUNE_AFTER_MS);
    for (const r of this.db.allSeries()) {
      const depthFrom = now - (FORECAST_RULES[r.timeframe].depthDays + 30) * DAY_MS;
      if (r.firstStart !== null && r.firstStart < depthFrom) {
        this.db.trimBefore(r.symbol, r.timeframe, depthFrom);
        r.firstStart = this.db.oldestStart(r.symbol, r.timeframe);
        if (r.replayTo !== null && r.firstStart !== null && r.replayTo < r.firstStart) r.replayTo = r.firstStart;
        this.db.saveSeries(r, now);
      }
    }
  }

  /** Drops queued closes and forecasts (forecast work paused for the day); a later close loads any gap again. */
  dropQueued(): void {
    this.closes = [];
    this.pending = [];
  }

  /** Forecast switched off: open runs are stopped (kept, not used). Switched on: they are measured again. */
  setEnabled(on: boolean): void {
    this.closes = [];
    this.pending = [];
    this.cache.clear();
    if (on) this.db.reviveStopped();
    else this.db.stopOpenEvents();
  }

  private seriesRow(symbol: string, tf: Timeframe, now: number): SeriesRow {
    const existing = this.db.series(symbol, tf);
    if (existing) return existing;
    const row: SeriesRow = { symbol, timeframe: tf, firstStart: null, lastStart: null, backfillFrom: now - FORECAST_RULES[tf].depthDays * DAY_MS, backfillDone: false, replayTo: null, replayMargin: null, replayWindow: null, evalJson: null, lastWatched: now };
    this.db.saveSeries(row, now);
    return row;
  }

  /** One page of older history; false when the backfill stopped (done or Delta failed). */
  private async backfillPage(client: DeltaClient, row: SeriesRow, now: number): Promise<boolean> {
    const interval = TIMEFRAME_MS[row.timeframe];
    // Re-watched coin: the depth is counted from today, and only the gap before the stored history is loaded.
    const target = now - FORECAST_RULES[row.timeframe].depthDays * DAY_MS;
    if (row.backfillFrom === null || row.backfillFrom < target) row.backfillFrom = target;
    const end = row.firstStart ?? now;
    const r = await client.candles(row.symbol, row.timeframe, PAGE, end);
    if (!r.ok) {
      this.print(`forecast history ${row.symbol} ${row.timeframe}: ${r.error.kind}`);
      return false;
    }
    const page = closedOnly(r.value, row.timeframe, now).filter(c => c.start >= row.backfillFrom!);
    if (page.length) this.db.putCandles(row.symbol, row.timeframe, page, now);
    const oldest = page.length ? Math.min(...page.map(c => c.start)) : null;
    const newest = page.length ? Math.max(...page.map(c => c.start)) : null;
    if (oldest !== null) row.firstStart = Math.min(row.firstStart ?? oldest, oldest);
    if (newest !== null) row.lastStart = Math.max(row.lastStart ?? newest, newest);
    // Done when the depth is reached, or Delta has nothing older (the coin's listing date).
    if (oldest === null || oldest <= row.backfillFrom + interval || (row.firstStart !== null && end - (row.firstStart ?? end) < interval)) {
      row.backfillDone = true;
      row.firstStart = this.db.oldestStart(row.symbol, row.timeframe) ?? row.firstStart; // older history from an earlier watch counts
    }
    this.db.saveSeries(row, now);
    return true;
  }

  /** Newest candles for a series that gets no live candles (BTC, or a coin with runs still open). */
  private async topUp(client: DeltaClient, row: SeriesRow, now: number): Promise<void> {
    // Only the missing candles (a small answer: little to parse), at most one page.
    const missing = row.lastStart === null ? PAGE : Math.ceil((now - row.lastStart) / TIMEFRAME_MS[row.timeframe]) + 2;
    const r = await client.candles(row.symbol, row.timeframe, Math.min(PAGE, Math.max(5, missing)), now);
    if (!r.ok) return;
    const page = closedOnly(r.value, row.timeframe, now);
    if (!page.length) return;
    this.db.putCandles(row.symbol, row.timeframe, page, now);
    row.lastStart = Math.max(row.lastStart ?? 0, ...page.map(c => c.start));
    row.firstStart = Math.min(row.firstStart ?? row.lastStart, ...page.map(c => c.start));
    this.db.saveSeries(row, now);
  }

  /** Replays the next slice of stored history into events; false when there was nothing to replay. */
  private replaySlice(row: SeriesRow, s: UserSettings, now: number): boolean {
    const margin = s.signal.marginPct;
    if (row.firstStart === null || row.lastStart === null) return false;
    const windowNow = windowBarsFor(s, row.timeframe);
    if (row.replayMargin === null || Math.abs(row.replayMargin - margin) > 1e-9 || (row.replayWindow !== null && row.replayWindow !== windowNow)) {
      // New margin, or a new fixed window: the history is replayed again (a window change updates finished runs'
      // labels in place, slice by slice, with no other work held up).
      row.replayMargin = margin;
      row.replayTo = null;
    }
    row.replayWindow = windowNow;
    const interval = TIMEFRAME_MS[row.timeframe];
    const from = row.replayTo ?? row.firstStart;
    if (from > row.lastStart) return false;
    const to = Math.min(row.lastStart, from + (REPLAY_SLICE - 1) * interval);
    const rules = FORECAST_RULES[row.timeframe];
    const windowBars = windowBarsFor(s, row.timeframe);
    // Warm-up before the slice (EMA and ranks) and the run after it (labels), so slice edges change nothing.
    const candles = this.db.candles(row.symbol, row.timeframe, from - FEATURE_CANDLES * interval, to + (rules.capBars + windowBars + 1) * interval);
    const btc = new Map(this.db.candles(BTC_SYMBOL, row.timeframe, from - 30 * interval, to).map(c => [c.start, c.close]));
    for (const seg of contiguousSegments(candles, interval)) {
      const events = buildEvents(row.symbol, row.timeframe, seg, { marginPct: margin, periods: this.pair, btcCloseByStart: btc, windowBars, capBars: rules.capBars, fromStart: from, toStart: to });
      for (const e of events) {
        const labels: StoredLabels | null = e.labels ? { ...e.labels, windowBars } : null;
        const id = eventId(e.symbol, e.timeframe, e.candleStart, e.direction);
        const readyAt = e.candleStart + readyAfterBars(rules.capBars, windowBars) * interval;
        const choppy = e.choppy ?? false;
        if (!this.db.insertEvent({ ...e, labels, id, marginPct: margin, source: 'replay', hidden: false, choppy, status: labels ? 'done' : 'open', readyAt }, now)) {
          // Already stored (a live cross, or an earlier replay): bring its features and sideways flag up to date.
          if (labels) this.db.updateWindowLabels(id, labels);
          this.db.refreshEvent(id, e.features, choppy);
        }
      }
    }
    row.replayTo = to + interval;
    this.db.saveSeries(row, now);
    return true;
  }

  /** Measures open runs that have finished, and scores their forecasts. Returns how many were finished. */
  private labelPass(s: UserSettings, now: number, max: number): number {
    let done = 0;
    for (const e of this.db.readyEvents(now, max)) {
      const interval = TIMEFRAME_MS[e.timeframe];
      const rules = FORECAST_RULES[e.timeframe];
      const windowBars = windowBarsFor(s, e.timeframe);
      const horizon = e.candleStart + readyAfterBars(rules.capBars, windowBars) * interval;
      if (horizon > now) {
        this.db.retryLater(e.id, horizon); // the window was made longer since it was recorded
        continue;
      }
      const labels = this.measure(e, windowBars);
      if (labels) {
        this.db.setLabels(e.id, labels, 'done');
        this.scoreIfForecast(e, labels, now);
        done++;
      } else if (horizon < now - 2 * DAY_MS) {
        this.db.setLabels(e.id, null, 'stopped'); // the candles it needs never arrived (gap, or the coin left long ago)
      } else {
        this.db.retryLater(e.id, now + Math.max(interval, 15 * 60_000)); // candles still on their way: the others go first
      }
    }
    return done;
  }

  private measure(e: StoredEvent, windowBars: number): StoredLabels | null {
    const interval = TIMEFRAME_MS[e.timeframe];
    const rules = FORECAST_RULES[e.timeframe];
    const candles = this.db.candles(e.symbol, e.timeframe, e.candleStart - (this.pair.slow * 6 + 120) * interval, e.candleStart + (Math.max(rules.capBars, windowBars) + 1) * interval);
    const seg = contiguousSegments(candles, interval).find(g => g.some(c => c.start === e.candleStart));
    if (!seg) return null;
    const crosses = replayCrosses(seg, this.pair, e.marginPct);
    const index = seg.findIndex(c => c.start === e.candleStart);
    const next = crosses.find(c => c.index > index && c.direction !== e.direction)?.index ?? null;
    const labels = labelCross(seg, { index, direction: e.direction }, next, { windowBars, capBars: rules.capBars });
    return labels ? { ...labels, windowBars } : null;
  }

  private scoreIfForecast(e: StoredEvent, labels: StoredLabels, now: number): void {
    const f = this.db.forecastOf(e.id);
    if (!f || f.scoredAt !== null || f.body === 'null') return;
    const body = JSON.parse(f.body) as { forecast: Forecast; windowBars: number };
    const fc = body.forecast;
    this.db.score(
      e.id,
      {
        maxRun: labels.mfePct,
        windowMax: labels.windowMaxPct,
        windowClose: labels.windowClosePct,
        runBars: labels.runBars,
        runCapped: labels.runCapped,
        inside: labels.mfePct >= fc.maxRun.p25 && labels.mfePct <= fc.maxRun.p75,
        loss: rangeLoss(labels.mfePct, fc.maxRun),
        sameWindow: body.windowBars === labels.windowBars,
        // The comparison for the daily report: the network's error and the plain forecast's on the same cross.
        ...(fc.shadow
          ? {
              nnLoss: rangeLoss(labels.mfePct, fc.shadow.neural ? fc.shadow.maxRun : fc.maxRun),
              plainLoss: rangeLoss(labels.mfePct, fc.shadow.neural ? fc.maxRun : fc.shadow.maxRun),
              nnUsed: !fc.shadow.neural
            }
          : {})
      },
      now
    );
  }

  /** Tests a few more events of one model (walk-forward); returns how many were tested. */
  private evalSlice(row: SeriesRow, margin: number, now: number): number {
    const cfg = this.modelFor(row.timeframe, margin);
    const cfgKey = modelConfigKey(cfg);
    let ev = parseEval(row.evalJson);
    if (ev && Math.abs(ev.margin - margin) > 1e-9) ev = null;
    const finished = ev && ev.up?.result && ev.down?.result;
    // A new tuned setting starts a new test (the last results stay on show until it finishes).
    const otherSetting = ev && (ev.cfg ?? DEFAULT_KEY) !== cfgKey;
    if (!ev || otherSetting || (finished && now - ev.startedAt >= EVAL_EVERY_MS)) {
      ev = { startedAt: now, margin, cfg: cfgKey, up: null, down: null, last: ev?.last ?? { up: null, down: null } };
    } else if (finished) {
      return 0;
    }
    let tested = 0;
    for (const d of ['up', 'down'] as const) {
      const side = ev[d];
      if (side?.result) continue;
      // The lists are read once per test (kept for its duration), so each run only computes.
      const key = `eval|${row.symbol}|${row.timeframe}|${d}|${margin}|${ev.startedAt}`;
      if (!this.cache.has(`${key}|own`) || !this.cache.has(`${key}|pool`)) {
        // Reading the lists is this run's work; the test itself starts in the next one.
        this.cached(`${key}|own`, ev.startedAt, () => this.db.doneEvents(row.symbol, row.timeframe, d, margin, OWN_LIMIT));
        this.cached(`${key}|pool`, ev.startedAt, () => this.db.pooledEvents(row.timeframe, d, margin, row.symbol, POOL_LIMIT));
        ev[d] = side;
        row.evalJson = JSON.stringify(ev);
        this.db.saveSeries(row, now);
        return 1;
      }
      const mine = this.cached(`${key}|own`, ev.startedAt, () => this.db.doneEvents(row.symbol, row.timeframe, d, margin, OWN_LIMIT));
      const pool = this.cached(`${key}|pool`, ev.startedAt, () => this.db.pooledEvents(row.timeframe, d, margin, row.symbol, POOL_LIMIT));
      const st: SideEval = side ?? { next: Math.max(testStart(mine.length), mine.length - EVAL_MAX_TESTS), total: mine.length, sums: emptySums(), result: null };
      const to = Math.min(st.next + EVAL_SLICE, mine.length);
      st.sums = evaluateSlice(mine, pool, st.next, to, st.sums, cfg);
      tested += to - st.next;
      st.next = to;
      if (st.next >= mine.length) {
        st.result = summarise(d, mine.length, st.sums);
        ev.last[d] = st.result;
        this.cache.delete(`${key}|own`);
        this.cache.delete(`${key}|pool`);
      }
      ev[d] = st;
      break; // one side per slice
    }
    row.evalJson = JSON.stringify(ev);
    this.db.saveSeries(row, now);
    return Math.max(tested, 1);
  }

  // ================================================================ tuned settings (the weekly tuner)

  private tuning(): Partial<Record<Timeframe, TunedModel>> {
    if (this.tunedCache) return this.tunedCache;
    const raw = safeJson<Record<string, unknown>>(this.db.tuning());
    const out: Partial<Record<Timeframe, TunedModel>> = {};
    // Stored settings are checked again: a bad row falls back to the default instead of breaking forecasts.
    for (const [tf, v] of Object.entries(raw ?? {})) {
      const t = parseTuned(v);
      if (isTimeframe(tf) && t) out[tf] = t;
    }
    this.tunedCache = out;
    return out;
  }

  /** The model setting forecasts and tests use on a timeframe: the tuned one when it was made at this margin. */
  modelFor(tf: Timeframe, margin: number): ModelConfig {
    const t = this.tuning()[tf];
    return t && Math.abs(t.margin - margin) < 1e-9 ? t.config : DEFAULT_MODEL;
  }

  /** One page of finished crosses for the tuner, at this margin, after `afterId` (ids sort by coin, then timeframe). */
  exportPage(afterId: string, margin: number, limit: number): { margin: number; tuning: Partial<Record<Timeframe, TunedModel>>; events: unknown[]; next: string | null } {
    const n = Math.max(1, Math.min(EXPORT_MAX, Math.floor(limit)));
    const rows = this.db.exportDone(afterId, margin, n);
    const events = rows.map(r => ({ id: r.id, symbol: r.symbol, timeframe: r.timeframe, direction: r.direction, candleStart: r.candleStart, features: safeJson<unknown[]>(r.features), labels: safeJson<unknown>(r.labels) }));
    return { margin, tuning: this.tuning(), events, next: rows.length === n ? rows[rows.length - 1]!.id : null };
  }

  /**
   * Stores tuned settings from the tuner (`models`: timeframe -> { config, metrics }), replacing those timeframes
   * only. Everything is checked; nothing is stored when any part is wrong.
   */
  applyTuning(raw: unknown, margin: number, now: number): { ok: true; applied: Timeframe[] } | { ok: false; status: number; errors: string[] } {
    const errors: string[] = [];
    const body = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    if (!body) return { ok: false, status: 400, errors: ['body must be a JSON object'] };
    if (typeof body.margin !== 'number' || Math.abs(body.margin - margin) > 1e-9) {
      return { ok: false, status: 409, errors: [`tuned at margin ${String(body.margin)}, but the bot now uses ${margin}: run the tuner again`] };
    }
    const tunedAt = body.tunedAt;
    if (typeof tunedAt !== 'number' || !Number.isFinite(tunedAt) || tunedAt > now + 3_600_000 || tunedAt < now - 7 * DAY_MS) errors.push('tunedAt must be epoch ms within the last 7 days');
    const models = body.models;
    if (typeof models !== 'object' || models === null || Array.isArray(models) || !Object.keys(models).length) return { ok: false, status: 400, errors: [...errors, 'models must be an object with at least one timeframe'] };
    const next = { ...this.tuning() };
    const applied: Timeframe[] = [];
    for (const [tf, v] of Object.entries(models)) {
      if (!isTimeframe(tf)) {
        errors.push(`${tf}: not a timeframe`);
        continue;
      }
      const t = parseTuned({ ...(v as object), tunedAt, margin });
      if (!t) {
        const c = checkModelConfig((v as { config?: unknown } | null)?.config);
        errors.push(`${tf}: ${c.ok ? 'metrics must be numbers (events, tested, gain, coverage, loss, currentLoss)' : `config ${c.errors.join('; ')}`}`);
        continue;
      }
      next[tf] = t;
      applied.push(tf);
    }
    if (errors.length) return { ok: false, status: 422, errors };
    this.db.setTuning(JSON.stringify(next));
    this.tunedCache = next;
    this.print(`forecast tuning stored for ${applied.join(', ')}`);
    return { ok: true, applied };
  }

  /** Back to the default setting on one timeframe, or on all of them. */
  resetTuning(tf: Timeframe | null): void {
    const next = { ...this.tuning() };
    if (tf) delete next[tf];
    const empty = tf === null || !Object.keys(next).length;
    this.db.setTuning(empty ? null : JSON.stringify(next));
    this.tunedCache = empty ? {} : next;
  }

  /** Every timeframe's setting for the control panel. */
  tuningStatus(margin: number): TuningStatus[] {
    const t = this.tuning();
    return TIMEFRAMES.map(tf => {
      const m = t[tf];
      return { timeframe: tf, tuned: !!m, active: !!m && Math.abs(m.margin - margin) < 1e-9, tunedAt: m?.tunedAt ?? null, metrics: m?.metrics ?? null, config: this.modelFor(tf, margin) };
    });
  }

  // ================================================================ the neural network (the weekly job)

  private neural(tf: Timeframe): NeuralModel | null {
    if (this.neuralCache.has(tf)) return this.neuralCache.get(tf)!;
    // Stored networks are checked again: a bad row means the plain forecast, never a broken one.
    const raw = safeJson<unknown>(this.db.neural(tf));
    const parsed = raw === null ? null : parseNeural(raw);
    const v = parsed?.ok ? parsed.value : null;
    this.neuralCache.set(tf, v);
    return v;
  }

  /** The network forecasts use on a timeframe: the stored one when it was trained at this margin. */
  neuralFor(tf: Timeframe, margin: number): NeuralModel | null {
    const n = this.neural(tf);
    return n && Math.abs(n.margin - margin) < 1e-9 ? n : null;
  }

  /**
   * Stores one timeframe's network from the weekly job ({ timeframe, margin, trainedAt, blend, metrics, model }).
   * One timeframe per call keeps each upload small. Nothing is stored when any part is wrong or it misses the gate.
   */
  applyNeural(raw: unknown, margin: number, now: number): { ok: true; applied: Timeframe[] } | { ok: false; status: number; errors: string[] } {
    const body = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    if (!body) return { ok: false, status: 400, errors: ['body must be a JSON object (or it was over 256 KB)'] };
    if (typeof body.margin !== 'number' || Math.abs(body.margin - margin) > 1e-9) {
      return { ok: false, status: 409, errors: [`trained at margin ${String(body.margin)}, but the bot now uses ${margin}: run the job again`] };
    }
    const tf = body.timeframe;
    if (!isTimeframe(tf)) return { ok: false, status: 400, errors: ['timeframe must be one of ' + TIMEFRAMES.join(', ')] };
    const at = body.trainedAt;
    if (typeof at !== 'number' || !Number.isFinite(at) || at > now + 3_600_000 || at < now - 7 * DAY_MS) return { ok: false, status: 422, errors: ['trainedAt must be epoch ms within the last 7 days'] };
    const n = parseNeural(body);
    if (!n.ok) return { ok: false, status: 422, errors: n.errors.map(e => `${tf}: ${e}`) };
    this.db.setNeural(tf, JSON.stringify(n.value));
    this.neuralCache.set(tf, n.value);
    const { model: _weights, ...summary } = n.value;
    this.setNeuralIndex({ ...this.neuralIndex(), [tf]: summary });
    this.print(`forecast network stored for ${tf} (blend ${n.value.blend}, gain ${(n.value.metrics.gain * 100).toFixed(1)}%)`);
    return { ok: true, applied: [tf] };
  }

  /** Removes the network of one timeframe, or of all of them (that timeframe goes back to the plain forecast). */
  resetNeural(tf: Timeframe | null): void {
    const index = { ...this.neuralIndex() };
    for (const t of tf ? [tf] : TIMEFRAMES) {
      this.db.setNeural(t, null);
      this.neuralCache.set(t, null);
      delete index[t];
    }
    this.setNeuralIndex(index);
  }

  private neuralIndex(): Partial<Record<Timeframe, Omit<NeuralModel, 'model'>>> {
    if (!this.neuralIndexCache) {
      const raw = safeJson<Record<string, Omit<NeuralModel, 'model'>>>(this.db.neuralIndex()) ?? {};
      const out: Partial<Record<Timeframe, Omit<NeuralModel, 'model'>>> = {};
      for (const [tf, v] of Object.entries(raw)) if (isTimeframe(tf) && typeof v === 'object' && v !== null) out[tf] = v;
      this.neuralIndexCache = out;
    }
    return this.neuralIndexCache;
  }

  private setNeuralIndex(index: Partial<Record<Timeframe, Omit<NeuralModel, 'model'>>>): void {
    this.db.setNeuralIndex(Object.keys(index).length ? JSON.stringify(index) : null);
    this.neuralIndexCache = index;
  }

  /** Every timeframe's network for the control panel. */
  neuralStatus(margin: number): NeuralStatus[] {
    const index = this.neuralIndex();
    return TIMEFRAMES.map(tf => {
      const n = index[tf];
      const ok = !!n && typeof n.margin === 'number';
      return { timeframe: tf, trained: ok, active: ok && Math.abs(n!.margin - margin) < 1e-9, trainedAt: n?.trainedAt ?? null, blend: n?.blend ?? null, metrics: n?.metrics ?? null };
    });
  }

  // ================================================================ control panel and the daily file

  status(watched: ReadonlyMap<string, readonly Timeframe[]>, s: UserSettings, now: number, recount = true): ModelStatus[] {
    const counts = new Map<string, { up: number; down: number; open: number }>();
    // Counting every stored run reads every run (rows read count against the free plan), so the count is kept a while,
    // and while forecast work is paused for the day's limits it is not read again at all.
    const stale = !this.eventCountsCache || now - this.eventCountsCache.at >= COUNTS_CACHE_MS || now < this.eventCountsCache.at;
    if (!this.eventCountsCache || (stale && recount)) this.eventCountsCache = { at: now, rows: this.db.eventCounts() };
    for (const c of this.eventCountsCache.rows) {
      const k = `${c.symbol}|${c.timeframe}`;
      const v = counts.get(k) ?? { up: 0, down: 0, open: 0 };
      if (c.status === 'done' && c.direction === 'up') v.up += c.n;
      else if (c.status === 'done') v.down += c.n;
      else if (c.status === 'open') v.open += c.n;
      counts.set(k, v);
    }
    const out: ModelStatus[] = [];
    const seen = new Set<string>();
    const add = (symbol: string, tf: Timeframe, row: SeriesRow | null): void => {
      const k = modelKey(symbol, tf);
      // BTC kept only for the market feature (not watched, never learned from) is not a model.
      if (seen.has(k) || (symbol === BTC_SYMBOL && !(watched.get(BTC_SYMBOL)?.includes(tf) ?? false) && !counts.has(k))) return;
      seen.add(k);
      const interval = TIMEFRAME_MS[tf];
      const depthFrom = row?.backfillFrom ?? now - FORECAST_RULES[tf].depthDays * DAY_MS;
      const history = row?.backfillDone ? 1 : row?.firstStart != null ? Math.min(1, Math.max(0, (now - row.firstStart) / Math.max(1, now - depthFrom))) : 0;
      const replay = row?.firstStart != null && row.lastStart != null && row.replayTo != null ? Math.min(1, Math.max(0, (row.replayTo - row.firstStart) / Math.max(interval, row.lastStart + interval - row.firstStart))) : 0;
      const ev = parseEval(row?.evalJson ?? null);
      const sideProgress = (x: SideEval | null): number => (x?.result ? 1 : x && x.total > 0 ? Math.max(0, (x.next - testStart(x.total)) / Math.max(1, x.total - testStart(x.total))) : 0);
      const tested = ev ? (sideProgress(ev.up) + sideProgress(ev.down)) / 2 : 0;
      const last = ev?.last ?? { up: null, down: null };
      const results = [last.up, last.down].filter((r): r is WalkForwardResult => r !== null && r.tested > 0);
      const avg = (pick: (r: WalkForwardResult) => number): number | null => {
        const v = results.map(pick).filter(Number.isFinite);
        return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
      };
      const on = !s.forecast.disabled.includes(k);
      const isWatched = watched.get(symbol)?.includes(tf) ?? false;
      const stage: ModelStatus['stage'] = !s.forecast.enabled || !on || !row ? 'waiting' : history < 1 ? 'loading history' : replay < 0.999 ? 'replaying' : last.up || last.down ? 'ready' : 'testing';
      out.push({
        symbol,
        timeframe: tf,
        watched: isWatched,
        on,
        history,
        replay,
        tested,
        stage,
        candles: row?.firstStart != null && row.lastStart != null ? Math.round((row.lastStart - row.firstStart) / interval) + 1 : 0,
        events: counts.get(k) ?? { up: 0, down: 0, open: 0 },
        confidence: { up: last.up ? confidenceOf(last.up) : null, down: last.down ? confidenceOf(last.down) : null },
        coverage: avg(r => r.coverage),
        improvement: avg(r => r.improvement),
        recent: this.db.recentInside(symbol, tf, 20),
        lastForecastAt: this.db.lastForecastAt(symbol, tf),
        windowBars: windowBarsFor(s, tf)
      });
    };
    const rows = new Map(this.db.allSeries().map(r => [modelKey(r.symbol, r.timeframe), r]));
    for (const [symbol, tfs] of watched) for (const tf of tfs) add(symbol, tf, rows.get(modelKey(symbol, tf)) ?? null);
    for (const r of rows.values()) add(r.symbol, r.timeframe, r);
    return out.sort((a, b) => Number(b.watched) - Number(a.watched) || a.symbol.localeCompare(b.symbol) || TIMEFRAME_MS[a.timeframe] - TIMEFRAME_MS[b.timeframe]);
  }

  /** The real data behind one model's card (history, replay, what it learned, its test, live forecasts). */
  detail(symbol: string, tf: Timeframe, watched: ReadonlyMap<string, readonly Timeframe[]>, s: UserSettings, now: number): ModelDetail | null {
    const model = this.status(watched, s, now).find(m => m.symbol === symbol && m.timeframe === tf);
    if (!model) return null;
    const row = this.db.series(symbol, tf);
    const btc = symbol === BTC_SYMBOL ? row : this.db.series(BTC_SYMBOL, tf);
    const replay = { replayedTo: row?.replayTo ?? null, marginPct: row?.replayMargin ?? null, windowBars: row?.replayWindow ?? null, done: { up: 0, down: 0 }, open: 0, stopped: 0, choppy: 0, replayed: 0, live: 0 };
    for (const c of this.db.modelCounts(symbol, tf)) {
      if (c.status === 'done') replay.done[c.direction === 'up' ? 'up' : 'down'] += c.n;
      else if (c.status === 'open') replay.open += c.n;
      else replay.stopped += c.n;
      if (c.choppy) replay.choppy += c.n;
      if (c.source === 'live') replay.live += c.n;
      else replay.replayed += c.n;
    }
    const margin = s.signal.marginPct;
    const learned = { up: runStats(this.db.doneEvents(symbol, tf, 'up', margin, OWN_LIMIT)), down: runStats(this.db.doneEvents(symbol, tf, 'down', margin, OWN_LIMIT)) };
    const ev = parseEval(row?.evalJson ?? null);
    const side = (d: Direction): SideTest => {
      const x = ev?.[d] ?? null;
      const start = x ? testStart(x.total) : 0;
      const tests = x ? Math.min(EVAL_MAX_TESTS, x.total - start) : 0;
      const progress = x?.result ? 1 : x && x.total > 0 ? Math.max(0, (x.next - Math.max(start, x.total - EVAL_MAX_TESTS)) / Math.max(1, tests)) : 0;
      return { progress, tests, runs: x?.total ?? 0, result: ev?.last[d] ?? null };
    };
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return {
      model,
      history: { firstStart: row?.firstStart ?? null, lastStart: row?.lastStart ?? null, candles: model.candles, depthDays: FORECAST_RULES[tf].depthDays, wantedFrom: row?.backfillFrom ?? null, done: row?.backfillDone ?? false, btcReady: btc?.backfillDone ?? false },
      replay,
      learned,
      test: { startedAt: ev?.startedAt ?? null, up: side('up'), down: side('down') },
      recentRuns: this.db.recentEvents(symbol, tf, 20).map(e => ({
        candleStart: e.candleStart,
        direction: e.direction,
        source: e.source,
        status: e.status,
        choppy: e.choppy,
        hidden: e.hidden,
        maxRun: e.labels ? e.labels.mfePct : null,
        windowClose: e.labels ? e.labels.windowClosePct : null,
        runBars: e.labels ? e.labels.runBars : null,
        runCapped: e.labels?.runCapped ?? false
      })),
      forecasts: this.db.recentForecasts(symbol, tf, 20).map(f => {
        const body = safeJson<{ forecast?: Forecast } | null>(f.body);
        const score = safeJson<{ maxRun?: number; windowClose?: number; inside?: boolean } | null>(f.score);
        const fc = body?.forecast ?? null;
        return {
          candleStart: f.candleStart,
          createdAt: f.createdAt,
          direction: f.direction === 'down' ? 'down' : 'up',
          kind: f.kind,
          confidence: f.confidence,
          choppy: f.choppy === 1,
          hidden: f.hidden === 1,
          maxRun: fc ? fc.maxRun : null,
          windowClose: fc ? num(fc.windowClose.p50) : null,
          runBars: fc ? num(fc.runBars.p50) : null,
          scoredAt: f.scoredAt,
          actualMaxRun: num(score?.maxRun),
          actualWindowClose: num(score?.windowClose),
          inside: typeof score?.inside === 'boolean' ? score.inside : null
        };
      })
    };
  }

  /** The forecasts scored in [from, to) as a CSV file, and the one-line summary for the daily report. */
  dailyCsv(from: number, to: number, timeZone: string): { summary: string; csv: string; rows: number } {
    const rows = this.db.scored(from, to);
    const local = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const when = (ms: number): string => local.format(ms).replace(',', '');
    const lines = [
      csvRow([
        'alert_candle', 'symbol', 'timeframe', 'side', 'kind', 'confidence', 'choppy', 'alert_hidden', 'entry',
        'forecast_max_run_low', 'forecast_max_run_likely', 'forecast_max_run_high', 'actual_max_run', 'inside_range',
        'forecast_window_close', 'actual_window_close', 'window_bars', 'forecast_bars_likely', 'actual_bars', 'run_capped', 'scored_at',
        // Added 2026-12-23 at the end, so older columns keep their place.
        'model', 'other_model', 'other_max_run_likely'
      ])
    ];
    let inside = 0;
    const cmp = { n: 0, nn: 0, plain: 0 };
    const modelName = (f: Forecast | undefined): string => (!f?.model ? '' : f.model.neural !== null ? 'network' : f.model.tuned ? 'nearest-neighbour (tuned)' : 'nearest-neighbour');
    for (const r of rows) {
      const [symbol, tf, start, dir] = r.eventId.split('|');
      const body = JSON.parse(r.body) as { entry: number; windowBars: number; forecast: Forecast } | null;
      const sc = JSON.parse(r.score) as { maxRun: number; windowClose: number; runBars: number; runCapped: boolean; inside: boolean; nnLoss?: number; plainLoss?: number };
      if (sc.inside) inside++;
      if (Number.isFinite(sc.nnLoss) && Number.isFinite(sc.plainLoss)) {
        cmp.n++;
        cmp.nn += sc.nnLoss!;
        cmp.plain += sc.plainLoss!;
      }
      const shadow = body?.forecast.shadow;
      lines.push(
        csvRow([
          when(Number(start)), symbol, tf, dir === 'up' ? 'bullish' : 'bearish', r.kind, r.confidence, r.choppy ? 'yes' : 'no', r.hidden ? 'yes' : 'no', body?.entry,
          body?.forecast.maxRun.p25, body?.forecast.maxRun.p50, body?.forecast.maxRun.p75, sc.maxRun, sc.inside ? 'yes' : 'no',
          body?.forecast.windowClose.p50, sc.windowClose, body?.windowBars, body?.forecast.runBars.p50, sc.runBars, sc.runCapped ? 'yes' : 'no', when(r.scoredAt),
          modelName(body?.forecast), shadow ? (shadow.neural ? 'network' : 'nearest-neighbour') : '', shadow?.maxRun.p50
        ])
      );
    }
    // The network against the plain forecast on the same finished crosses (lower average error is better).
    const vs = cmp.n
      ? ` · network vs plain on ${cmp.n}: average error ${(cmp.nn / cmp.n).toFixed(2)} vs ${(cmp.plain / cmp.n).toFixed(2)} (network ${cmp.plain > 0 ? `${Math.abs(100 * (1 - cmp.nn / cmp.plain)).toFixed(1)}% ${cmp.nn <= cmp.plain ? 'better' : 'worse'}` : 'even'})`
      : '';
    const summary = rows.length
      ? `Forecasts: ${rows.length} checked since the last report · ${Math.round((100 * inside) / rows.length)}% landed inside the likely range (about 50% is honest)${vs}`
      : 'Forecasts: none finished since the last report';
    return { summary, csv: `${lines.join('\r\n')}\r\n`, rows: rows.length };
  }
}
