// SQL for the forecast tables (created by migration 4 in core/store/store.ts). Writes are kept small for the free
// plan's 100,000 rows a day: candles go 250 to a row, and each cross is one event row plus one forecast row.
import { isTimeframe, TIMEFRAME_MS, type Timeframe } from '../config/settings.ts';
import type { Candle } from '../domain/candles.ts';
import type { Direction } from '../domain/signal.ts';
import type { SqlDriver } from '../store/sql.ts';
import { FEATURE_NAMES, type Features } from './config.ts';
import type { ForecastEvent } from './dataset.ts';
import type { EventLabels } from './events.ts';
import type { LabeledEvent } from './model.ts';

export const CHUNK_BARS = 250;

export interface SeriesRow {
  symbol: string;
  timeframe: Timeframe;
  /** Oldest and newest stored candle starts, or null before any. */
  firstStart: number | null;
  lastStart: number | null;
  /** Backfill target: the oldest candle start wanted (depth from today). */
  backfillFrom: number | null;
  backfillDone: boolean;
  /** Crosses are replayed into events up to (not including) this candle start, at replayMargin. */
  replayTo: number | null;
  replayMargin: number | null;
  /** Fixed window the replayed labels were measured with (a change replays the history again). */
  replayWindow: number | null;
  /** Walk-forward test state and results (JSON, see service.ts). */
  evalJson: string | null;
  lastWatched: number;
}

export type EventStatus = 'open' | 'done' | 'stopped';

export interface StoredEvent extends ForecastEvent {
  id: string;
  marginPct: number;
  source: 'replay' | 'live';
  hidden: boolean;
  choppy: boolean;
  status: EventStatus;
  /** When an open run can first be measured (its cap and window have passed). */
  readyAt?: number;
}

/** Labels as stored: the window they were measured with travels with them. */
export type StoredLabels = EventLabels & { windowBars: number };

export const eventId = (symbol: string, tf: Timeframe, candleStart: number, direction: Direction): string => `${symbol}|${tf}|${candleStart}|${direction}`;

/** Key range of one model's event ids ("SYMBOL|tf|..."; "}" sorts right after "|"). */
const modelRange = (symbol: string, tf: Timeframe): [string, string] => [`${symbol}|${tf}|`, `${symbol}|${tf}}`];

type CandleTuple = [number, number, number, number, number, number];

interface EventDbRow {
  id: string;
  symbol: string;
  timeframe: string;
  direction: string;
  candle_start: number;
  entry: number;
  margin_pct: number;
  source: string;
  hidden: number;
  choppy: number;
  features: string;
  labels: string | null;
  status: string;
}

function toFeatures(json: string): Features {
  const list = JSON.parse(json) as (number | null)[];
  const f = {} as Features;
  FEATURE_NAMES.forEach((name, i) => {
    const v = list[i];
    f[name] = typeof v === 'number' ? v : Number.NaN;
  });
  return f;
}

const fromFeatures = (f: Features): string => JSON.stringify(FEATURE_NAMES.map(n => (Number.isFinite(f[n]) ? Number(f[n].toPrecision(7)) : null)));

function toEvent(r: EventDbRow): StoredEvent {
  return {
    id: r.id,
    symbol: r.symbol,
    timeframe: (isTimeframe(r.timeframe) ? r.timeframe : '15m') as Timeframe,
    direction: r.direction === 'down' ? 'down' : 'up',
    candleStart: r.candle_start,
    entry: r.entry,
    marginPct: r.margin_pct,
    source: r.source === 'live' ? 'live' : 'replay',
    hidden: r.hidden === 1,
    choppy: r.choppy === 1,
    features: toFeatures(r.features),
    labels: r.labels ? (JSON.parse(r.labels) as StoredLabels) : null,
    status: r.status === 'done' ? 'done' : r.status === 'stopped' ? 'stopped' : 'open'
  };
}

const EVENT_COLUMNS = 'id, symbol, timeframe, direction, candle_start, entry, margin_pct, source, hidden, choppy, features, labels, status';
/** Bars after a cross until its run and window are both complete. */
export const readyAfterBars = (capBars: number, windowBars: number): number => Math.max(capBars, windowBars) + 1;
const sameMargin = 'ABS(margin_pct - ?) < 0.000001';

export class ForecastDb {
  private readonly sql: SqlDriver;
  /** Bumped on every event write, so cached event lists know when to reload. */
  version = 0;

  constructor(sql: SqlDriver) {
    this.sql = sql;
  }

  // ---------------------------------------------------------------- candles

  static chunkStart(start: number, tf: Timeframe): number {
    const span = CHUNK_BARS * TIMEFRAME_MS[tf];
    return Math.floor(start / span) * span;
  }

  /** Merges closed candles into their chunks (later copies of a candle replace earlier ones). */
  putCandles(symbol: string, tf: Timeframe, candles: readonly Candle[], now: number): void {
    const byChunk = new Map<number, Candle[]>();
    for (const c of candles) {
      if (!(Number.isFinite(c.start) && c.close > 0)) continue;
      const k = ForecastDb.chunkStart(c.start, tf);
      let list = byChunk.get(k);
      if (!list) byChunk.set(k, (list = []));
      list.push(c);
    }
    for (const [chunk, list] of byChunk) {
      const existing = this.sql.all<{ data: string }>('SELECT data FROM fc_candles WHERE symbol = ? AND timeframe = ? AND chunk_start = ?', symbol, tf, chunk)[0];
      const merged = new Map<number, CandleTuple>();
      if (existing) for (const t of JSON.parse(existing.data) as CandleTuple[]) merged.set(t[0], t);
      let changed = !existing;
      for (const c of list) {
        const t: CandleTuple = [c.start, c.open, c.high, c.low, c.close, c.volume];
        const old = merged.get(c.start);
        if (!old || old.some((v, i) => v !== t[i])) {
          merged.set(c.start, t);
          changed = true;
        }
      }
      if (!changed) continue;
      const data = JSON.stringify([...merged.values()].sort((a, b) => a[0] - b[0]));
      this.sql.run(
        'INSERT INTO fc_candles (symbol, timeframe, chunk_start, data, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(symbol, timeframe, chunk_start) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
        symbol, tf, chunk, data, now
      );
    }
  }

  /** Stored candles with start in [from, to], ascending. */
  candles(symbol: string, tf: Timeframe, from: number, to: number): Candle[] {
    const rows = this.sql.all<{ data: string }>(
      'SELECT data FROM fc_candles WHERE symbol = ? AND timeframe = ? AND chunk_start >= ? AND chunk_start <= ? ORDER BY chunk_start',
      symbol, tf, ForecastDb.chunkStart(from, tf), to
    );
    const out: Candle[] = [];
    for (const r of rows) {
      for (const t of JSON.parse(r.data) as CandleTuple[]) {
        if (t[0] >= from && t[0] <= to) out.push({ start: t[0], open: t[1], high: t[2], low: t[3], close: t[4], volume: t[5] });
      }
    }
    return out;
  }

  /** The newest `count` stored candles up to `to`, ascending. */
  lastCandles(symbol: string, tf: Timeframe, count: number, to: number): Candle[] {
    const all = this.candles(symbol, tf, to - (count + CHUNK_BARS) * TIMEFRAME_MS[tf], to);
    return all.slice(-count);
  }

  /** Start of the oldest stored candle, or null. */
  oldestStart(symbol: string, tf: Timeframe): number | null {
    const r = this.sql.all<{ data: string }>('SELECT data FROM fc_candles WHERE symbol = ? AND timeframe = ? ORDER BY chunk_start LIMIT 1', symbol, tf)[0];
    const first = r ? (JSON.parse(r.data) as CandleTuple[])[0] : undefined;
    return first ? first[0] : null;
  }

  /** Deletes whole chunks that end before `before` (history older than the depth is not needed). */
  trimBefore(symbol: string, tf: Timeframe, before: number): void {
    this.sql.run('DELETE FROM fc_candles WHERE symbol = ? AND timeframe = ? AND chunk_start < ?', symbol, tf, ForecastDb.chunkStart(before, tf) - CHUNK_BARS * TIMEFRAME_MS[tf]);
  }

  deleteCandlesOf(symbol: string, tf: Timeframe): void {
    this.sql.run('DELETE FROM fc_candles WHERE symbol = ? AND timeframe = ?', symbol, tf);
  }

  // ---------------------------------------------------------------- series progress

  series(symbol: string, tf: Timeframe): SeriesRow | null {
    return this.allSeries().find(s => s.symbol === symbol && s.timeframe === tf) ?? null;
  }

  allSeries(): SeriesRow[] {
    return this.sql
      .all<{ symbol: string; timeframe: string; first_start: number | null; last_start: number | null; backfill_from: number | null; backfill_done: number; replay_to: number | null; replay_margin: number | null; replay_window: number | null; eval: string | null; last_watched: number }>(
        'SELECT symbol, timeframe, first_start, last_start, backfill_from, backfill_done, replay_to, replay_margin, replay_window, eval, last_watched FROM fc_series ORDER BY symbol, timeframe'
      )
      .filter(r => isTimeframe(r.timeframe))
      .map(r => ({
        symbol: r.symbol,
        timeframe: r.timeframe as Timeframe,
        firstStart: r.first_start,
        lastStart: r.last_start,
        backfillFrom: r.backfill_from,
        backfillDone: r.backfill_done === 1,
        replayTo: r.replay_to,
        replayMargin: r.replay_margin,
        replayWindow: r.replay_window,
        evalJson: r.eval,
        lastWatched: r.last_watched
      }));
  }

  saveSeries(r: SeriesRow, now: number): void {
    this.sql.run(
      `INSERT INTO fc_series (symbol, timeframe, first_start, last_start, backfill_from, backfill_done, replay_to, replay_margin, replay_window, eval, last_watched, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(symbol, timeframe) DO UPDATE SET first_start = excluded.first_start, last_start = excluded.last_start,
         backfill_from = excluded.backfill_from, backfill_done = excluded.backfill_done, replay_to = excluded.replay_to,
         replay_margin = excluded.replay_margin, replay_window = excluded.replay_window, eval = excluded.eval, last_watched = excluded.last_watched, updated_at = excluded.updated_at`,
      r.symbol, r.timeframe, r.firstStart, r.lastStart, r.backfillFrom, r.backfillDone ? 1 : 0, r.replayTo, r.replayMargin, r.replayWindow, r.evalJson, r.lastWatched, now
    );
  }

  // ---------------------------------------------------------------- events

  /** Records a cross; false when it is already there (a live cross that the replay also finds, or the reverse). */
  insertEvent(e: StoredEvent, now: number): boolean {
    const added = this.sql.run(
      `INSERT OR IGNORE INTO fc_event (id, symbol, timeframe, direction, candle_start, entry, margin_pct, source, hidden, choppy, features, labels, status, created_at, ready_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      e.id, e.symbol, e.timeframe, e.direction, e.candleStart, e.entry, e.marginPct, e.source, e.hidden ? 1 : 0, e.choppy ? 1 : 0,
      fromFeatures(e.features), e.labels ? JSON.stringify(e.labels) : null, e.status, now, e.readyAt ?? e.candleStart
    );
    if (added) this.version++;
    return added;
  }

  /** A replay found new labels for a finished run that was measured with another fixed window: they replace the old ones. */
  updateWindowLabels(id: string, labels: StoredLabels): void {
    if (this.sql.run("UPDATE fc_event SET labels = ? WHERE id = ? AND status = 'done' AND json_extract(labels, '$.windowBars') <> ?", JSON.stringify(labels), id, labels.windowBars)) this.version++;
  }

  /** New features and sideways flag for a stored run, written only when they changed (a replay after an update). */
  refreshEvent(id: string, features: Features, choppy: boolean): void {
    if (this.sql.run('UPDATE fc_event SET features = ?, choppy = ? WHERE id = ? AND (features IS NOT ? OR choppy <> ?)', fromFeatures(features), choppy ? 1 : 0, id, fromFeatures(features), choppy ? 1 : 0)) this.version++;
  }

  /** Which way of building replayed runs the stored ones come from (null before version 2). */
  replayVersion(): number | null {
    const r = this.sql.all<{ value: string }>("SELECT value FROM meta WHERE key = 'fc_replay_version'")[0];
    return r ? Number(r.value) : null;
  }

  setReplayVersion(v: number): void {
    this.sql.run("INSERT INTO meta (key, value) VALUES ('fc_replay_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(v));
  }

  setLabels(id: string, labels: StoredLabels | null, status: EventStatus): void {
    this.sql.run('UPDATE fc_event SET labels = ?, status = ? WHERE id = ?', labels ? JSON.stringify(labels) : null, status, id);
    this.version++;
  }

  event(id: string): StoredEvent | null {
    const r = this.sql.all<EventDbRow>(`SELECT ${EVENT_COLUMNS} FROM fc_event WHERE id = ?`, id)[0];
    return r ? toEvent(r) : null;
  }

  /** The newest `limit` completed events of one coin, timeframe and side at this margin, oldest first. */
  doneEvents(symbol: string, tf: Timeframe, direction: Direction, marginPct: number, limit = 100_000): LabeledEvent[] {
    return this.sql
      .all<EventDbRow>(`SELECT ${EVENT_COLUMNS} FROM fc_event WHERE symbol = ? AND timeframe = ? AND direction = ? AND status = 'done' AND ${sameMargin} ORDER BY candle_start DESC LIMIT ?`, symbol, tf, direction, marginPct, limit)
      .map(toEvent)
      .reverse() as LabeledEvent[];
  }

  /** Live events since `since` that have no forecast yet (forecasts are made after the alert has gone out). */
  unforecastedLive(since: number, limit: number): StoredEvent[] {
    return this.sql
      .all<EventDbRow>(`SELECT ${EVENT_COLUMNS.split(', ').map(c => `e.${c}`).join(', ')} FROM fc_event e LEFT JOIN fc_forecast f ON f.event_id = e.id WHERE e.source = 'live' AND e.created_at >= ? AND f.event_id IS NULL ORDER BY e.created_at LIMIT ?`, since, limit)
      .map(toEvent);
  }

  /** Forecast switched on again: runs stopped while it was off are measured again (if their candles are there). */
  reviveStopped(): void {
    if (this.sql.run("UPDATE fc_event SET status = 'open', ready_at = 0 WHERE status = 'stopped'")) this.version++;
  }

  /** The newest completed events of other coins on this timeframe and side (the pooled model), newest first. */
  pooledEvents(tf: Timeframe, direction: Direction, marginPct: number, excludeSymbol: string, limit: number): LabeledEvent[] {
    return this.sql
      .all<EventDbRow>(`SELECT ${EVENT_COLUMNS} FROM fc_event WHERE timeframe = ? AND direction = ? AND status = 'done' AND symbol <> ? AND ${sameMargin} ORDER BY candle_start DESC LIMIT ?`, tf, direction, excludeSymbol, marginPct, limit)
      .map(toEvent) as LabeledEvent[];
  }

  /** The last event of a coin and timeframe before a candle (for prev_run_mfe). */
  previousEvent(symbol: string, tf: Timeframe, before: number, marginPct: number): StoredEvent | null {
    const r = this.sql.all<EventDbRow>(`SELECT ${EVENT_COLUMNS} FROM fc_event WHERE symbol = ? AND timeframe = ? AND candle_start < ? AND ${sameMargin} ORDER BY candle_start DESC LIMIT 1`, symbol, tf, before, marginPct)[0];
    return r ? toEvent(r) : null;
  }

  /** Open runs that can be measured by now, the longest waiting first. */
  readyEvents(now: number, limit: number): StoredEvent[] {
    return this.sql.all<EventDbRow>(`SELECT ${EVENT_COLUMNS} FROM fc_event WHERE status = 'open' AND ready_at <= ? ORDER BY ready_at LIMIT ?`, now, limit).map(toEvent);
  }

  /** Not measurable yet (candles missing): tried again later, so it does not hold up the others. */
  retryLater(id: string, at: number): void {
    this.sql.run('UPDATE fc_event SET ready_at = ? WHERE id = ?', at, id);
  }

  /** Coins and timeframes that still have runs being measured. */
  openSeries(): { symbol: string; timeframe: string }[] {
    return this.sql.all("SELECT DISTINCT symbol, timeframe FROM fc_event INDEXED BY fc_event_open WHERE status = 'open'");
  }

  eventCounts(): { symbol: string; timeframe: string; direction: string; status: string; n: number }[] {
    return this.sql.all('SELECT symbol, timeframe, direction, status, COUNT(*) AS n FROM fc_event GROUP BY symbol, timeframe, direction, status');
  }

  /** Stops open runs (Forecast switched off): they are kept, but never used for training. */
  stopOpenEvents(): void {
    if (this.sql.run("UPDATE fc_event SET status = 'stopped' WHERE status = 'open'")) this.version++;
  }

  // ---------------------------------------------------------------- forecasts and scores

  insertForecast(eventId: string, kind: 'confirmed' | 'realtime', confidence: string, body: unknown, now: number): void {
    this.sql.run('INSERT OR IGNORE INTO fc_forecast (event_id, created_at, kind, confidence, body) VALUES (?, ?, ?, ?, ?)', eventId, now, kind, confidence, JSON.stringify(body));
  }

  forecastOf(eventId: string): { body: string; kind: string; confidence: string; scoredAt: number | null } | null {
    const r = this.sql.all<{ body: string; kind: string; confidence: string; scored_at: number | null }>('SELECT body, kind, confidence, scored_at FROM fc_forecast WHERE event_id = ?', eventId)[0];
    return r ? { body: r.body, kind: r.kind, confidence: r.confidence, scoredAt: r.scored_at } : null;
  }

  score(eventId: string, score: unknown, now: number): void {
    this.sql.run('UPDATE fc_forecast SET score = ?, scored_at = ? WHERE event_id = ? AND scored_at IS NULL', JSON.stringify(score), now, eventId);
  }

  /** Forecasts scored in [from, to), oldest first, with their event. */
  scored(from: number, to: number): { eventId: string; createdAt: number; kind: string; confidence: string; body: string; score: string; scoredAt: number; hidden: boolean; choppy: boolean }[] {
    return this.sql
      .all<{ event_id: string; created_at: number; kind: string; confidence: string; body: string; score: string; scored_at: number; hidden: number; choppy: number }>(
        `SELECT f.event_id, f.created_at, f.kind, f.confidence, f.body, f.score, f.scored_at, e.hidden, e.choppy
         FROM fc_forecast f JOIN fc_event e ON e.id = f.event_id WHERE f.scored_at >= ? AND f.scored_at < ? ORDER BY f.scored_at`,
        from, to
      )
      .map(r => ({ eventId: r.event_id, createdAt: r.created_at, kind: r.kind, confidence: r.confidence, body: r.body, score: r.score, scoredAt: r.scored_at, hidden: r.hidden === 1, choppy: r.choppy === 1 }));
  }

  /** Inside-range share of the last `limit` scored forecasts of one coin and timeframe. */
  recentInside(symbol: string, tf: Timeframe, limit: number): { n: number; inside: number } {
    // A key range on the forecast table (ids start with "SYMBOL|tf|") reads only this model's forecasts; a join
    // through the event table would read every run of the model (rows read count against the free plan).
    const rows = this.sql.all<{ score: string }>('SELECT score FROM fc_forecast WHERE event_id >= ? AND event_id < ? AND scored_at IS NOT NULL ORDER BY scored_at DESC LIMIT ?', ...modelRange(symbol, tf), limit);
    let inside = 0;
    for (const r of rows) if ((JSON.parse(r.score) as { inside?: boolean }).inside) inside++;
    return { n: rows.length, inside };
  }

  lastForecastAt(symbol: string, tf: Timeframe): number | null {
    return this.sql.all<{ at: number | null }>('SELECT MAX(created_at) AS at FROM fc_forecast WHERE event_id >= ? AND event_id < ?', ...modelRange(symbol, tf))[0]?.at ?? null;
  }

  /** One model's events counted by source, status, side and choppy (the panel's detail view). */
  modelCounts(symbol: string, tf: Timeframe): { source: string; status: string; direction: string; choppy: number; n: number }[] {
    return this.sql.all('SELECT source, status, direction, choppy, COUNT(*) AS n FROM fc_event WHERE symbol = ? AND timeframe = ? GROUP BY source, status, direction, choppy', symbol, tf);
  }

  /** One model's newest events (any status), newest first. */
  recentEvents(symbol: string, tf: Timeframe, limit: number): StoredEvent[] {
    return this.sql.all<EventDbRow>(`SELECT ${EVENT_COLUMNS} FROM fc_event WHERE symbol = ? AND timeframe = ? ORDER BY candle_start DESC LIMIT ?`, symbol, tf, limit).map(toEvent);
  }

  /** One model's newest forecasts with their event and, once the run finished, the score. Newest first. */
  recentForecasts(symbol: string, tf: Timeframe, limit: number): { eventId: string; createdAt: number; kind: string; confidence: string; body: string; scoredAt: number | null; score: string | null; direction: string; candleStart: number; choppy: number; hidden: number }[] {
    return this.sql.all(
      `SELECT f.event_id AS eventId, f.created_at AS createdAt, f.kind, f.confidence, f.body, f.scored_at AS scoredAt, f.score, e.direction, e.candle_start AS candleStart, e.choppy, e.hidden
         FROM fc_forecast f CROSS JOIN fc_event e ON e.id = f.event_id WHERE f.event_id >= ? AND f.event_id < ? ORDER BY f.created_at DESC LIMIT ?`,
      ...modelRange(symbol, tf), limit
    );
  }

  /**
   * Finished crosses in id order after `afterId`, for the weekly tuner's download (one page per call; a page reads
   * about `limit` rows, and the whole table once per download).
   */
  exportDone(afterId: string, marginPct: number, limit: number): { id: string; symbol: string; timeframe: string; direction: string; candleStart: number; features: string; labels: string }[] {
    return this.sql.all(
      `SELECT id, symbol, timeframe, direction, candle_start AS candleStart, features, labels FROM fc_event WHERE id > ? AND status = 'done' AND labels IS NOT NULL AND ${sameMargin} ORDER BY id LIMIT ?`,
      afterId, marginPct, limit
    );
  }

  /** Tuned model settings by timeframe (one meta row; the tuner replaces it). */
  tuning(): string | null {
    return this.sql.all<{ value: string }>("SELECT value FROM meta WHERE key = 'fc_tuning'")[0]?.value ?? null;
  }

  setTuning(json: string | null): void {
    if (json === null) this.sql.run("DELETE FROM meta WHERE key = 'fc_tuning'");
    else this.sql.run("INSERT INTO meta (key, value) VALUES ('fc_tuning', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", json);
  }

  /** The weekly job's neural network for one timeframe (one meta row each, about 80 KB, read once per restart). */
  neural(tf: string): string | null {
    return this.sql.all<{ value: string }>('SELECT value FROM meta WHERE key = ?', `fc_nn:${tf}`)[0]?.value ?? null;
  }

  setNeural(tf: string, json: string | null): void {
    if (json === null) this.sql.run('DELETE FROM meta WHERE key = ?', `fc_nn:${tf}`);
    else this.sql.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', `fc_nn:${tf}`, json);
  }

  /** A small summary of the stored networks (no weights), so the control panel never reads the big rows. */
  neuralIndex(): string | null {
    return this.sql.all<{ value: string }>("SELECT value FROM meta WHERE key = 'fc_nn_index'")[0]?.value ?? null;
  }

  setNeuralIndex(json: string | null): void {
    if (json === null) this.sql.run("DELETE FROM meta WHERE key = 'fc_nn_index'");
    else this.sql.run("INSERT INTO meta (key, value) VALUES ('fc_nn_index', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", json);
  }

  /** Drops candle chunks of coins not watched since `before` (their small event rows stay). */
  pruneUnwatched(before: number): void {
    for (const s of this.allSeries()) {
      if (s.lastWatched >= before) continue;
      this.deleteCandlesOf(s.symbol, s.timeframe);
      this.sql.run('DELETE FROM fc_series WHERE symbol = ? AND timeframe = ?', s.symbol, s.timeframe);
    }
  }
}
