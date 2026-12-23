// The phase 2 experiment of the neural network plan: does a small network on top of the nearest-neighbour forecast
// beat it on the bot's own finished crosses? Walk-forward by calendar month (UTC): for each of the newest test
// months, the network trains only on crosses whose runs had finished before that month began, picks how much of its
// correction to use on the newest 15% of that history, and is then scored on the month's crosses next to the
// nearest-neighbour forecast. Every nearest-neighbour forecast here is made exactly as a live one would have been:
// from the coin's own crosses finished before it (newest 500) and other coins' (newest 200).
// Offline only (scripts/nn-experiment.ts on GitHub Actions or a PC). Nothing here changes what the bot sends.
import type { Timeframe } from '../config/settings.ts';
import { DEFAULT_MODEL, type ModelConfig } from './config.ts';
import { rangeLoss, spearman } from './evaluate.ts';
import { forecast, type Forecast, type LabeledEvent, type Range } from './model.ts';
import { correctForecast, fitInputScaler, predictNn, rawInputs, scaleInputs, trainModel, type Example, type NnModel, type TrainOptions } from './nn.ts';

export interface ExperimentOptions {
  /** How many of the newest calendar months are test months. */
  testMonths: number;
  /** Nets averaged per model (different random starts). */
  seeds: number;
  train: Partial<TrainOptions>;
  ownLimit: number;
  poolLimit: number;
  /** Newest share of each month's training history held back to stop training and pick the blend. */
  validShare: number;
  /** The gate for a timeframe: at least this gain over the nearest-neighbour model in each of the last `gateMonths`. */
  minGain: number;
  gateMonths: number;
  minTested: number;
  coverage: readonly [number, number];
}

export const DEFAULT_EXPERIMENT: ExperimentOptions = {
  testMonths: 3,
  seeds: 5,
  train: {},
  ownLimit: 500,
  poolLimit: 200,
  validShare: 0.15,
  minGain: 0.03,
  gateMonths: 3,
  minTested: 300,
  coverage: [0.4, 0.6]
};

const BLENDS = [0, 0.25, 0.5, 0.75, 1] as const;

export interface Scores {
  tested: number;
  /** Mean pinball loss of the max run (25/50/75%), percent of entry. */
  loss: number;
  /** Share of actual max runs inside the 25 to 75% band. */
  coverage: number;
  /** Spearman correlation of forecast median with actual max run. */
  rank: number;
  /** Brier score of the +1% chance. */
  brier1: number;
}

export interface MonthResult {
  /** First day of the test month, YYYY-MM. */
  month: string;
  timeframe: Timeframe;
  trainedOn: number;
  /** Share of the network's correction used (picked on held-back history). */
  blend: number;
  knn: Scores;
  nn: Scores;
  blended: Scores;
  /** 1 - blended / nearest-neighbour loss. */
  gain: number;
}

export interface TimeframeVerdict {
  timeframe: Timeframe;
  months: number;
  tested: number;
  /** Smallest gain of the gate months, share of the band that held the actual run, and the mean ranking score. */
  gain: number;
  coverage: number;
  rank: number;
  passed: boolean;
  reason: string;
}

export interface ExperimentResult {
  events: number;
  usable: number;
  months: MonthResult[];
  verdicts: TimeframeVerdict[];
}

interface Row {
  e: LabeledEvent;
  knn: Forecast;
}

/** Nearest-neighbour forecasts for every cross, each from what was known before it (as a live forecast). */
function knnRows(events: readonly LabeledEvent[], configs: Partial<Record<Timeframe, ModelConfig>>, o: ExperimentOptions): Row[] {
  const rows: Row[] = [];
  const byTf = new Map<Timeframe, LabeledEvent[]>();
  for (const e of events) {
    let l = byTf.get(e.timeframe);
    if (!l) byTf.set(e.timeframe, (l = []));
    l.push(e);
  }
  for (const [tf, list] of byTf) {
    const cfg = configs[tf] ?? DEFAULT_MODEL;
    const groups = new Map<string, LabeledEvent[]>();
    for (const e of list) {
      const k = `${e.symbol}|${e.direction}`;
      let g = groups.get(k);
      if (!g) groups.set(k, (g = []));
      g.push(e);
    }
    for (const g of groups.values()) g.sort((a, b) => a.candleStart - b.candleStart);
    const bySide = { up: list.filter(e => e.direction === 'up'), down: list.filter(e => e.direction === 'down') };
    for (const side of [bySide.up, bySide.down]) side.sort((a, b) => b.candleStart - a.candleStart);
    for (const g of groups.values()) {
      for (const e of g) {
        const known = (h: LabeledEvent): boolean => h.labels.completeAtStart < e.candleStart;
        const own = g.filter(known).slice(-o.ownLimit);
        if (own.length < 10) continue;
        const pool: LabeledEvent[] = [];
        for (const h of bySide[e.direction]) {
          if (pool.length >= o.poolLimit) break;
          if (h.symbol !== e.symbol && known(h)) pool.push(h);
        }
        const f = forecast(own, pool, e.features, e.candleStart, cfg);
        if (f && Number.isFinite(e.features.atr_pct) && e.features.atr_pct > 0) rows.push({ e, knn: f });
      }
    }
  }
  return rows;
}

const target = (e: LabeledEvent): Example['t'] => ({
  maxRunAtr: e.labels.mfePct / e.features.atr_pct,
  windowCloseAtr: e.labels.windowClosePct / e.features.atr_pct,
  reach1: e.labels.mfePct >= 1 ? 1 : 0,
  reach2: e.labels.mfePct >= 2 ? 1 : 0
});

function scores(items: readonly { range: Range; reach1: number; actual: number }[]): Scores {
  let loss = 0;
  let inside = 0;
  let brier = 0;
  for (const it of items) {
    loss += rangeLoss(it.actual, it.range);
    if (it.actual >= it.range.p25 && it.actual <= it.range.p75) inside++;
    brier += (it.reach1 - (it.actual >= 1 ? 1 : 0)) ** 2;
  }
  const n = items.length;
  return { tested: n, loss: n ? loss / n : Number.NaN, coverage: n ? inside / n : Number.NaN, rank: spearman(items.map(i => [i.range.p50, i.actual] as [number, number])), brier1: n ? brier / n : Number.NaN };
}

const monthKey = (ms: number): string => new Date(ms).toISOString().slice(0, 7);
const monthStart = (key: string): number => Date.parse(`${key}-01T00:00:00Z`);
const nextMonth = (key: string): number => {
  const d = new Date(monthStart(key));
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};

/**
 * Runs the experiment. `configs` are the nearest-neighbour settings in use per timeframe (tuned or default), so the
 * network is compared with what the bot actually forecasts.
 */
export function runExperiment(events: readonly LabeledEvent[], configs: Partial<Record<Timeframe, ModelConfig>> = {}, options: Partial<ExperimentOptions> = {}): ExperimentResult {
  const o: ExperimentOptions = { ...DEFAULT_EXPERIMENT, ...options };
  const rows = knnRows(events, configs, o);
  const months = [...new Set(rows.map(r => monthKey(r.e.candleStart)))].sort().slice(-o.testMonths);
  const out: MonthResult[] = [];
  for (const month of months) {
    const from = monthStart(month);
    const to = nextMonth(month);
    // Only runs that had finished before the month began are known when the month starts.
    const history = rows.filter(r => r.e.labels.completeAtStart < from).sort((a, b) => a.e.candleStart - b.e.candleStart);
    const test = rows.filter(r => r.e.candleStart >= from && r.e.candleStart < to);
    if (history.length < 50 || !test.length) continue;
    const cut = Math.floor(history.length * (1 - o.validShare));
    const raw = (r: Row): number[] => rawInputs(r.e.features, r.e.timeframe, r.e.direction, r.knn);
    const scaler = fitInputScaler(history.slice(0, cut).map(raw));
    const ex = (r: Row): Example => ({ x: scaleInputs(scaler, raw(r)), t: target(r.e) });
    const model = trainModel(scaler, history.slice(0, cut).map(ex), history.slice(cut).map(ex), o.seeds, { ...o.train, seed: Number(month.replace('-', '')) });
    const nnOf = (r: Row) => predictNn(model, scaleInputs(scaler, raw(r)), r.e.features.atr_pct);
    const valid = history.slice(cut);
    for (const tf of [...new Set(test.map(r => r.e.timeframe))].sort()) {
      // The blend for this timeframe is picked on held-back history only (0 = the network is not used).
      const v = valid.filter(r => r.e.timeframe === tf).map(r => ({ r }));
      let blend = 0;
      let bestLoss = Number.POSITIVE_INFINITY;
      for (const g of BLENDS) {
        if (!v.length) break;
        const l = scores(
          v.map(({ r }) => {
            const c = correctForecast(model, g, r.knn, r.e.features, r.e.timeframe, r.e.direction) ?? r.knn;
            return { range: c.maxRun, reach1: c.reach1, actual: r.e.labels.mfePct };
          })
        ).loss;
        if (l < bestLoss - 1e-12) {
          bestLoss = l;
          blend = g;
        }
      }
      const t = test.filter(r => r.e.timeframe === tf).map(r => ({ r, nn: nnOf(r) }));
      const knn = scores(t.map(({ r }) => ({ range: r.knn.maxRun, reach1: r.knn.reach1, actual: r.e.labels.mfePct })));
      const nn = scores(t.map(({ r, nn: p }) => ({ range: p.maxRun, reach1: p.reach1, actual: r.e.labels.mfePct })));
      // Scored exactly as the bot would use it (correctForecast), so a pass here means the same numbers live.
      const blended = scores(
        t.map(({ r }) => {
          const c = correctForecast(model, blend, r.knn, r.e.features, r.e.timeframe, r.e.direction) ?? r.knn;
          return { range: c.maxRun, reach1: c.reach1, actual: r.e.labels.mfePct };
        })
      );
      out.push({ month, timeframe: tf, trainedOn: cut, blend, knn, nn, blended, gain: knn.loss > 0 ? 1 - blended.loss / knn.loss : Number.NaN });
    }
  }
  return { events: events.length, usable: rows.length, months: out, verdicts: verdicts(out, o) };
}

/** The gate of the plan: a timeframe passes only if the blend beat the current model in each of the last months. */
function verdicts(results: readonly MonthResult[], o: ExperimentOptions): TimeframeVerdict[] {
  const out: TimeframeVerdict[] = [];
  for (const tf of [...new Set(results.map(r => r.timeframe))].sort()) {
    const last = results.filter(r => r.timeframe === tf).slice(-o.gateMonths);
    const tested = last.reduce((a, r) => a + r.blended.tested, 0);
    let inside = 0;
    for (const r of last) inside += r.blended.coverage * r.blended.tested;
    const coverage = tested ? inside / tested : Number.NaN;
    let reason = '';
    if (last.length < o.gateMonths) reason = `only ${last.length} test month(s), need ${o.gateMonths}`;
    else if (tested < o.minTested) reason = `only ${tested} crosses tested, need ${o.minTested}`;
    else if (!last.every(r => r.gain >= o.minGain)) reason = `not ${(o.minGain * 100).toFixed(0)}% better in every month (${last.map(r => `${(r.gain * 100).toFixed(1)}%`).join(', ')})`;
    else if (!(coverage >= o.coverage[0] && coverage <= o.coverage[1])) reason = `band held ${(coverage * 100).toFixed(0)}% of actual runs, need ${o.coverage[0] * 100} to ${o.coverage[1] * 100}%`;
    const ranks = last.map(r => r.blended.rank).filter(Number.isFinite);
    const gain = last.length ? Math.min(...last.map(r => r.gain)) : Number.NaN;
    out.push({ timeframe: tf, months: last.length, tested, gain, coverage, rank: ranks.length ? ranks.reduce((a, b) => a + b, 0) / ranks.length : Number.NaN, passed: reason === '', reason });
  }
  return out;
}

export interface FinalModel {
  model: NnModel;
  /** Share of the network's correction to use, per timeframe, picked on the newest held-back crosses. */
  blends: Partial<Record<Timeframe, number>>;
  trainedOn: number;
}

/**
 * The model the weekly job uploads for the timeframes that passed: trained the same way as in each test month, but
 * on every cross whose run had finished by `now`, with the newest share held back to stop training and pick the blend.
 * Null when there is too little history.
 */
export function trainFinal(events: readonly LabeledEvent[], configs: Partial<Record<Timeframe, ModelConfig>>, now: number, options: Partial<ExperimentOptions> = {}): FinalModel | null {
  const o: ExperimentOptions = { ...DEFAULT_EXPERIMENT, ...options };
  const history = knnRows(events, configs, o)
    .filter(r => r.e.labels.completeAtStart < now)
    .sort((a, b) => a.e.candleStart - b.e.candleStart);
  if (history.length < 50) return null;
  const cut = Math.floor(history.length * (1 - o.validShare));
  const raw = (r: Row): number[] => rawInputs(r.e.features, r.e.timeframe, r.e.direction, r.knn);
  const scaler = fitInputScaler(history.slice(0, cut).map(raw));
  const ex = (r: Row): Example => ({ x: scaleInputs(scaler, raw(r)), t: target(r.e) });
  const valid = history.slice(cut);
  const model = trainModel(scaler, history.slice(0, cut).map(ex), valid.map(ex), o.seeds, { ...o.train, seed: 1 });
  const blends: Partial<Record<Timeframe, number>> = {};
  for (const tf of [...new Set(valid.map(r => r.e.timeframe))]) {
    const v = valid.filter(r => r.e.timeframe === tf);
    let best = Number.POSITIVE_INFINITY;
    for (const g of BLENDS) {
      const l = scores(v.map(r => {
        const c = correctForecast(model, g, r.knn, r.e.features, r.e.timeframe, r.e.direction) ?? r.knn;
        return { range: c.maxRun, reach1: c.reach1, actual: r.e.labels.mfePct };
      })).loss;
      if (l < best - 1e-12) {
        best = l;
        blends[tf] = g;
      }
    }
  }
  return { model, blends, trainedOn: cut };
}
