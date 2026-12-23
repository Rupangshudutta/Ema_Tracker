// A small neural network that sits on top of the nearest-neighbour forecast (phase 2 of the neural network plan).
// It reads a cross's 16 features, its timeframe and side, and what the nearest-neighbour model forecast for it, and
// outputs a corrected forecast of the same numbers. Plain TypeScript with no packages, so the identical code can
// train on GitHub Actions or a PC and, later, run inside the Worker. Phase 2 only uses it offline
// (scripts/nn-experiment.ts) to find out whether it beats the nearest-neighbour model at all.
//
// Shape: inputs -> 32 -> 16 -> 8, ReLU between layers. Outputs, all in ATR units (move / atr_pct) except the chances:
//   0..2  max run before the opposite cross: median, and the gaps down to the 25% and up to the 75% level
//   3..5  close at the end of the fixed window: the same three
//   6..7  chance of +1% and +2% (log-odds)
// Gaps go through softplus, so the 25% level can never sit above the median or the 75% level below it.
import { TIMEFRAMES, type Timeframe } from '../config/settings.ts';
import type { Direction } from '../domain/signal.ts';
import { FEATURE_NAMES, type Features } from './config.ts';
import type { Forecast, Range } from './model.ts';

export const NN_LAYERS = [32, 16] as const;
export const NN_OUTPUTS = 8;

/** One dense layer: w is rows (outputs) x cols (inputs), row by row. */
export interface Layer {
  rows: number;
  cols: number;
  w: number[];
  b: number[];
}

export interface Net {
  layers: Layer[];
}

/** Median and spread of each input over the training set, so inputs are on one scale (kept with the weights). */
export interface InputScaler {
  median: number[];
  iqr: number[];
}

/** A trained model: its scaler and one or more nets whose outputs are averaged. */
export interface NnModel {
  version: 1;
  scaler: InputScaler;
  nets: Net[];
}

/** What the network says for one cross, in percent of entry (the chances 0 to 1). */
export interface NnForecast {
  maxRun: Range;
  windowClose: Range;
  reach1: number;
  reach2: number;
}

/** Deterministic random numbers (the same seed always trains the same net). */
export function seeded(seed: number): () => number {
  let s = seed % 2147483647 || 1;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

const softplus = (x: number): number => (x > 20 ? x : Math.log1p(Math.exp(x)));
const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

// ------------------------------------------------------------------------------------------------- inputs

/** Raw inputs of one cross, before scaling. NaN marks a missing value (it becomes 0 after scaling). */
export function rawInputs(f: Features, timeframe: Timeframe, direction: Direction, knn: Forecast): number[] {
  const atr = f.atr_pct;
  const inAtr = (v: number): number => (atr > 0 ? v / atr : Number.NaN);
  return [
    ...FEATURE_NAMES.map(n => f[n]),
    Number.isFinite(f.prev_run_mfe) ? 0 : 1,
    Number.isFinite(f.btc_ret_20) ? 0 : 1,
    ...TIMEFRAMES.map(t => (t === timeframe ? 1 : 0)),
    direction === 'up' ? 1 : -1,
    inAtr(knn.maxRun.p25),
    inAtr(knn.maxRun.p50),
    inAtr(knn.maxRun.p75),
    inAtr(knn.windowClose.p50),
    knn.reach1,
    knn.ownShare
  ];
}

export const NN_INPUTS = FEATURE_NAMES.length + 2 + TIMEFRAMES.length + 1 + 6;

function quantile(sorted: readonly number[], q: number): number {
  if (!sorted.length) return Number.NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  return sorted[lo]! + (sorted[Math.ceil(pos)]! - sorted[lo]!) * (pos - lo);
}

export function fitInputScaler(rows: readonly number[][]): InputScaler {
  const median: number[] = [];
  const iqr: number[] = [];
  for (let j = 0; j < NN_INPUTS; j++) {
    const v = rows.map(r => r[j]!).filter(Number.isFinite).sort((a, b) => a - b);
    const m = quantile(v, 0.5);
    const spread = quantile(v, 0.75) - quantile(v, 0.25);
    median.push(Number.isFinite(m) ? m : 0);
    // One-hot and flag inputs often have no spread: they are left as they are.
    iqr.push(Number.isFinite(spread) && spread > 0 ? spread : 1);
  }
  return { median, iqr };
}

/** Scaled inputs, clipped to +-5; missing values become 0 (the median). One-hot inputs keep their 0/1 meaning. */
export function scaleInputs(s: InputScaler, raw: readonly number[]): number[] {
  return raw.map((v, j) => (Number.isFinite(v) ? Math.max(-5, Math.min(5, (v - s.median[j]!) / s.iqr[j]!)) : 0));
}

// ------------------------------------------------------------------------------------------------- the net

export function initNet(inputs: number, rand: () => number): Net {
  const sizes = [inputs, ...NN_LAYERS, NN_OUTPUTS];
  const layers: Layer[] = [];
  for (let l = 0; l < sizes.length - 1; l++) {
    const cols = sizes[l]!;
    const rows = sizes[l + 1]!;
    // He initialisation (uniform with the same variance) for ReLU layers.
    const limit = Math.sqrt(6 / cols);
    layers.push({ rows, cols, w: Array.from({ length: rows * cols }, () => (rand() * 2 - 1) * limit), b: new Array<number>(rows).fill(0) });
  }
  return { layers };
}

/** Activations of every layer (index 0 = the inputs); the last one is the raw output. */
export function forward(net: Net, x: readonly number[]): number[][] {
  const acts: number[][] = [x as number[]];
  for (let l = 0; l < net.layers.length; l++) {
    const L = net.layers[l]!;
    const a = acts[l]!;
    const out = new Array<number>(L.rows);
    for (let r = 0; r < L.rows; r++) {
      let s = L.b[r]!;
      const off = r * L.cols;
      for (let c = 0; c < L.cols; c++) s += L.w[off + c]! * a[c]!;
      out[r] = l < net.layers.length - 1 ? Math.max(0, s) : s;
    }
    acts.push(out);
  }
  return acts;
}

/** Adds this example's gradient (for the output gradient `g`) to `grads`, layer by layer. */
function backward(net: Net, acts: readonly number[][], g: readonly number[], grads: Layer[]): void {
  let delta = g.slice();
  for (let l = net.layers.length - 1; l >= 0; l--) {
    const L = net.layers[l]!;
    const G = grads[l]!;
    const a = acts[l]!;
    const prev = new Array<number>(L.cols).fill(0);
    for (let r = 0; r < L.rows; r++) {
      const d = delta[r]!;
      if (d === 0) continue;
      G.b[r]! += d;
      const off = r * L.cols;
      for (let c = 0; c < L.cols; c++) {
        G.w[off + c]! += d * a[c]!;
        prev[c]! += d * L.w[off + c]!;
      }
    }
    if (l > 0) for (let c = 0; c < L.cols; c++) prev[c] = a[c]! > 0 ? prev[c]! : 0; // ReLU of the layer below
    delta = prev;
  }
}

// ------------------------------------------------------------------------------------------------- outputs

const Q = [0.25, 0.5, 0.75] as const;

/** The three levels of a quantity from its three raw outputs (median, gap down, gap up). */
const levels = (o: readonly number[], at: number): [number, number, number] => [o[at]! - softplus(o[at + 1]!), o[at]!, o[at]! + softplus(o[at + 2]!)];

/** Targets of one cross: max run and window close in ATR units, and whether it reached +1% and +2%. */
export interface NnTarget {
  maxRunAtr: number;
  windowCloseAtr: number;
  reach1: 0 | 1;
  reach2: 0 | 1;
}

/** Weight of the two chances in the loss, against the six quantile levels. */
const CHANCE_WEIGHT = 0.25;

/** Loss of one example and its gradient with respect to the raw outputs. */
export function lossAndGrad(o: readonly number[], t: NnTarget): { loss: number; grad: number[] } {
  const grad = new Array<number>(NN_OUTPUTS).fill(0);
  let loss = 0;
  for (const [at, y] of [[0, t.maxRunAtr], [3, t.windowCloseAtr]] as const) {
    const lv = levels(o, at);
    for (let k = 0; k < 3; k++) {
      const e = y - lv[k]!;
      const q = Q[k]!;
      loss += Math.max(q * e, (q - 1) * e) / 3;
      // d loss / d level: -q above the level, 1 - q below it.
      const dl = (e > 0 ? -q : e < 0 ? 1 - q : 0) / 3;
      if (k === 0) {
        grad[at]! += dl;
        grad[at + 1]! += -dl * sigmoid(o[at + 1]!);
      } else if (k === 1) {
        grad[at]! += dl;
      } else {
        grad[at]! += dl;
        grad[at + 2]! += dl * sigmoid(o[at + 2]!);
      }
    }
  }
  for (const [at, y] of [[6, t.reach1], [7, t.reach2]] as const) {
    const p = Math.min(1 - 1e-7, Math.max(1e-7, sigmoid(o[at]!)));
    loss += CHANCE_WEIGHT * -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
    grad[at]! += CHANCE_WEIGHT * (p - y);
  }
  return { loss, grad };
}

/** The forecast of a model for scaled inputs, in percent of entry (`atrPct` scales ATR units back). */
export function predictNn(model: NnModel, scaledInput: readonly number[], atrPct: number): NnForecast {
  // Levels and chances are averaged over the nets (each net's levels are already in order, so the average is too).
  const sums = { mr: [0, 0, 0], wc: [0, 0, 0], r1: 0, r2: 0 };
  for (const net of model.nets) {
    const o = forward(net, scaledInput)[net.layers.length]!;
    const mr = levels(o, 0);
    const wc = levels(o, 3);
    for (let k = 0; k < 3; k++) {
      sums.mr[k]! += mr[k]!;
      sums.wc[k]! += wc[k]!;
    }
    sums.r1 += sigmoid(o[6]!);
    sums.r2 += sigmoid(o[7]!);
  }
  const n = model.nets.length;
  const pct = (v: number): number => (v / n) * atrPct;
  return {
    maxRun: { p25: Math.max(0, pct(sums.mr[0]!)), p50: Math.max(0, pct(sums.mr[1]!)), p75: Math.max(0, pct(sums.mr[2]!)) },
    windowClose: { p25: pct(sums.wc[0]!), p50: pct(sums.wc[1]!), p75: pct(sums.wc[2]!) },
    reach1: sums.r1 / n,
    reach2: sums.r2 / n
  };
}

// ------------------------------------------------------------------------------------------------- training

export interface TrainOptions {
  seed: number;
  epochs: number;
  batch: number;
  learningRate: number;
  /** Decoupled weight decay (AdamW), the main guard against learning noise on small data. */
  weightDecay: number;
  /** Training stops when the validation loss has not improved for this many epochs (the best epoch is kept). */
  patience: number;
}

export const DEFAULT_TRAIN: TrainOptions = { seed: 1, epochs: 40, batch: 64, learningRate: 0.001, weightDecay: 0.0001, patience: 5 };

export interface Example {
  x: number[];
  t: NnTarget;
}

const zerosLike = (net: Net): Layer[] => net.layers.map(L => ({ rows: L.rows, cols: L.cols, w: new Array<number>(L.w.length).fill(0), b: new Array<number>(L.b.length).fill(0) }));
const cloneNet = (net: Net): Net => ({ layers: net.layers.map(L => ({ rows: L.rows, cols: L.cols, w: L.w.slice(), b: L.b.slice() })) });

/** The gradient of one example's loss with respect to every weight (used by the gradient check in the tests). */
export function exampleGradient(net: Net, ex: Example): Layer[] {
  const grads = zerosLike(net);
  const acts = forward(net, ex.x);
  backward(net, acts, lossAndGrad(acts[net.layers.length]!, ex.t).grad, grads);
  return grads;
}

export function meanLoss(net: Net, data: readonly Example[]): number {
  if (!data.length) return Number.NaN;
  let s = 0;
  for (const ex of data) s += lossAndGrad(forward(net, ex.x)[net.layers.length]!, ex.t).loss;
  return s / data.length;
}

/** Trains one net with AdamW and early stopping on `valid`; returns the best net and its epochs. */
export function trainNet(train: readonly Example[], valid: readonly Example[], options: Partial<TrainOptions> = {}): { net: Net; epochs: number; validLoss: number } {
  const o: TrainOptions = { ...DEFAULT_TRAIN, ...options };
  const rand = seeded(o.seed * 7919 + 13);
  const net = initNet(NN_INPUTS, rand);
  const m = zerosLike(net);
  const v = zerosLike(net);
  const b1 = 0.9;
  const b2 = 0.999;
  let step = 0;
  let best = cloneNet(net);
  let bestLoss = meanLoss(net, valid);
  let bestEpoch = 0;
  const order = train.map((_, i) => i);
  for (let epoch = 1; epoch <= o.epochs; epoch++) {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
    for (let start = 0; start < order.length; start += o.batch) {
      const grads = zerosLike(net);
      const end = Math.min(order.length, start + o.batch);
      for (let k = start; k < end; k++) {
        const ex = train[order[k]!]!;
        const acts = forward(net, ex.x);
        backward(net, acts, lossAndGrad(acts[net.layers.length]!, ex.t).grad, grads);
      }
      const n = end - start;
      step++;
      const c1 = 1 - b1 ** step;
      const c2 = 1 - b2 ** step;
      net.layers.forEach((L, l) => {
        const update = (p: number[], g: number[], mm: number[], vv: number[], decay: boolean): void => {
          for (let i = 0; i < p.length; i++) {
            const gi = g[i]! / n;
            mm[i] = b1 * mm[i]! + (1 - b1) * gi;
            vv[i] = b2 * vv[i]! + (1 - b2) * gi * gi;
            p[i] = p[i]! - o.learningRate * ((mm[i]! / c1) / (Math.sqrt(vv[i]! / c2) + 1e-8) + (decay ? o.weightDecay * p[i]! : 0));
          }
        };
        update(L.w, grads[l]!.w, m[l]!.w, v[l]!.w, true);
        update(L.b, grads[l]!.b, m[l]!.b, v[l]!.b, false);
      });
    }
    const vl = meanLoss(net, valid);
    if (vl < bestLoss) {
      bestLoss = vl;
      best = cloneNet(net);
      bestEpoch = epoch;
    } else if (epoch - bestEpoch >= o.patience) {
      break;
    }
  }
  return { net: best, epochs: bestEpoch, validLoss: bestLoss };
}

/** Several nets from different seeds, averaged at prediction time. */
export function trainModel(scaler: InputScaler, train: readonly Example[], valid: readonly Example[], seeds: number, options: Partial<TrainOptions> = {}): NnModel {
  const nets: Net[] = [];
  for (let s = 1; s <= seeds; s++) nets.push(trainNet(train, valid, { ...options, seed: (options.seed ?? 0) * 100 + s }).net);
  return { version: 1, scaler, nets };
}

// ------------------------------------------------------------------------------------------------- storage

/** Largest weight an uploaded model may hold: anything bigger means training went wrong. */
const MAX_ABS_WEIGHT = 1000;
const MAX_NETS = 10;

/**
 * Checks a model from storage or an upload: version, input scaler and every layer's shape and numbers. The Worker
 * runs only a model that passes, so a bad upload can never break a forecast.
 */
export function checkNnModel(raw: unknown): { ok: true; value: NnModel } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
  if (!r) return { ok: false, errors: ['model must be an object'] };
  if (r.version !== 1) errors.push('model.version must be 1');
  const finiteList = (v: unknown, n: number, positive = false): v is number[] =>
    Array.isArray(v) && v.length === n && v.every(x => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= 1e9 && (!positive || x > 0));
  const sc = r.scaler as Record<string, unknown> | null | undefined;
  if (typeof sc !== 'object' || sc === null || !finiteList(sc.median, NN_INPUTS) || !finiteList(sc.iqr, NN_INPUTS, true)) errors.push(`model.scaler needs median and iqr lists of ${NN_INPUTS} numbers (iqr above 0)`);
  const sizes = [NN_INPUTS, ...NN_LAYERS, NN_OUTPUTS];
  const nets = r.nets;
  if (!Array.isArray(nets) || nets.length < 1 || nets.length > MAX_NETS) errors.push(`model.nets must hold 1 to ${MAX_NETS} nets`);
  else {
    nets.forEach((net, i) => {
      const layers = (net as { layers?: unknown } | null)?.layers;
      if (!Array.isArray(layers) || layers.length !== sizes.length - 1) {
        errors.push(`model.nets[${i}] must have ${sizes.length - 1} layers`);
        return;
      }
      layers.forEach((L, l) => {
        const x = L as Record<string, unknown> | null;
        const rows = sizes[l + 1]!;
        const cols = sizes[l]!;
        const okW = x !== null && Array.isArray(x.w) && x.w.length === rows * cols && x.w.every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_ABS_WEIGHT);
        const okB = x !== null && Array.isArray(x.b) && x.b.length === rows && x.b.every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_ABS_WEIGHT);
        if (!x || x.rows !== rows || x.cols !== cols || !okW || !okB) errors.push(`model.nets[${i}].layers[${l}] must be ${rows}x${cols} finite weights within +-${MAX_ABS_WEIGHT}`);
      });
    });
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: raw as NnModel };
}

/** The model with every number kept to `digits` significant digits, so an upload stays small (about 80 KB). */
export function roundModel(model: NnModel, digits = 5): NnModel {
  const round = (v: number): number => (v === 0 ? 0 : Number(v.toPrecision(digits)));
  return {
    version: 1,
    scaler: { median: model.scaler.median.map(round), iqr: model.scaler.iqr.map(v => Math.max(round(v), Number.MIN_VALUE)) },
    nets: model.nets.map(n => ({ layers: n.layers.map(L => ({ rows: L.rows, cols: L.cols, w: L.w.map(round), b: L.b.map(round) })) }))
  };
}

// ------------------------------------------------------------------------------------------------- use

const mix = (a: Range, b: Range, g: number): Range => ({ p25: a.p25 + g * (b.p25 - a.p25), p50: a.p50 + g * (b.p50 - a.p50), p75: a.p75 + g * (b.p75 - a.p75) });

/**
 * The nearest-neighbour forecast with the network's correction mixed in: `blend` 0 keeps the forecast as it is, 1
 * uses the network's max run, window close and chances. Every other part (window max, how long the move lasts, the
 * first dip, the neighbour counts) stays the nearest-neighbour model's. The experiment scores the same mix, so what
 * runs in the bot is what passed the test. Null when the cross has no usable ATR (the network works in ATR units).
 */
export function correctForecast(model: NnModel, blend: number, knn: Forecast, f: Features, timeframe: Timeframe, direction: Direction): Forecast | null {
  if (!(f.atr_pct > 0) || !(blend > 0)) return null;
  const p = predictNn(model, scaleInputs(model.scaler, rawInputs(f, timeframe, direction, knn)), f.atr_pct);
  const g = Math.min(1, blend);
  const maxRun = mix(knn.maxRun, p.maxRun, g);
  return {
    ...knn,
    maxRun: { p25: Math.max(0, maxRun.p25), p50: Math.max(0, maxRun.p50), p75: Math.max(0, maxRun.p75) },
    windowClose: mix(knn.windowClose, p.windowClose, g),
    reach1: knn.reach1 + g * (p.reach1 - knn.reach1),
    reach2: knn.reach2 + g * (p.reach2 - knn.reach2)
  };
}
