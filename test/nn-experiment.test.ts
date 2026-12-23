// Phase 2 of the neural network plan: the small network and the offline experiment. Nothing here runs in the bot.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FEATURE_NAMES, type Features } from '../core/forecast/config.ts';
import { runExperiment } from '../core/forecast/experiment.ts';
import type { LabeledEvent } from '../core/forecast/model.ts';
import { NN_INPUTS, exampleGradient, forward, initNet, lossAndGrad, meanLoss, predictNn, seeded, trainNet, type Example, type NnTarget } from '../core/forecast/nn.ts';

const HOUR = 3_600_000;
const T0 = Date.UTC(2025, 0, 1);

/** Synthetic crosses over about five months: the max run follows rsi_14, which the default forecast does not use. */
function events(signal: boolean, seed = 3): LabeledEvent[] {
  const r = seeded(seed);
  const out: LabeledEvent[] = [];
  for (const symbol of ['AAAUSD', 'BBBUSD', 'CCCUSD']) {
    for (const direction of ['up', 'down'] as const) {
      for (let i = 0; i < 300; i++) {
        const f = {} as Features;
        for (const n of FEATURE_NAMES) f[n] = r() * 2 - 1;
        f.atr_pct = 0.5 + r();
        f.rsi_14 = 30 + 40 * r();
        const driver = signal ? 3 * Math.max(0, (f.rsi_14 - 50) / 20) : 1.5 * r();
        const mfe = f.atr_pct * (0.2 + driver + 0.3 * r());
        const candleStart = T0 + i * 12 * HOUR + (direction === 'up' ? 0 : 6 * HOUR);
        out.push({
          symbol,
          timeframe: '1h',
          direction,
          candleStart,
          entry: 100,
          features: f,
          labels: { mfePct: mfe, maePct: 0.2, exitPct: mfe / 2, runBars: 10, runCapped: false, barsToPeak: 5, windowMaxPct: mfe, windowClosePct: mfe / 2, completeAtStart: candleStart + 3 * HOUR }
        });
      }
    }
  }
  return out;
}

describe('neural network', () => {
  it('back-propagation matches the slope measured by small nudges', () => {
    const rand = seeded(11);
    const net = initNet(NN_INPUTS, rand);
    const ex: Example = { x: Array.from({ length: NN_INPUTS }, () => rand() * 2 - 1), t: { maxRunAtr: 1.3, windowCloseAtr: -0.4, reach1: 1, reach2: 0 } };
    const g = exampleGradient(net, ex);
    const loss = (): number => lossAndGrad(forward(net, ex.x)[net.layers.length]!, ex.t).loss;
    let checked = 0;
    for (let l = 0; l < net.layers.length; l++) {
      for (const i of [0, 3, 7, 11]) {
        const w = net.layers[l]!.w;
        const keep = w[i]!;
        const h = 1e-5;
        w[i] = keep + h;
        const up = loss();
        w[i] = keep - h;
        const down = loss();
        w[i] = keep;
        const numeric = (up - down) / (2 * h);
        // The quantile loss has kinks, so allow a little room; a wrong sign or scale would be far off.
        assert.ok(Math.abs(numeric - g[l]!.w[i]!) < 1e-4 + 1e-3 * Math.abs(numeric), `layer ${l} weight ${i}: ${numeric} vs ${g[l]!.w[i]}`);
        checked++;
      }
    }
    assert.equal(checked, 12);
  });

  it('keeps the 25% level at or below the median and the 75% level at or above it', () => {
    const rand = seeded(5);
    const net = initNet(NN_INPUTS, rand);
    const model = { version: 1 as const, scaler: { median: new Array(NN_INPUTS).fill(0), iqr: new Array(NN_INPUTS).fill(1) }, nets: [net] };
    for (let n = 0; n < 50; n++) {
      const p = predictNn(model, Array.from({ length: NN_INPUTS }, () => rand() * 10 - 5), 0.8);
      assert.ok(p.windowClose.p25 <= p.windowClose.p50 && p.windowClose.p50 <= p.windowClose.p75);
      assert.ok(p.maxRun.p25 <= p.maxRun.p50 && p.maxRun.p50 <= p.maxRun.p75);
      assert.ok(p.reach1 >= 0 && p.reach1 <= 1);
    }
  });

  it('learns a pattern, trains the same net from the same seed, and stops early on the held-back set', () => {
    const rand = seeded(9);
    const make = (n: number): Example[] =>
      Array.from({ length: n }, () => {
        const x = Array.from({ length: NN_INPUTS }, () => rand() * 2 - 1);
        const y = 2 * Math.max(0, x[0]!) + 0.1 * rand();
        const t: NnTarget = { maxRunAtr: y, windowCloseAtr: y / 2, reach1: y > 1 ? 1 : 0, reach2: y > 1.5 ? 1 : 0 };
        return { x, t };
      });
    const train = make(600);
    const valid = make(200);
    const a = trainNet(train, valid, { seed: 4, epochs: 30 });
    const b = trainNet(train, valid, { seed: 4, epochs: 30 });
    assert.deepEqual(a.net.layers[0]!.w.slice(0, 5), b.net.layers[0]!.w.slice(0, 5));
    const untrained = meanLoss(initNet(NN_INPUTS, seeded(4 * 7919 + 13)), valid);
    assert.ok(a.validLoss < untrained * 0.5, `trained ${a.validLoss} vs untrained ${untrained}`);
    assert.ok(a.epochs >= 1 && a.epochs <= 30);
  });
});

describe('neural network experiment', () => {
  it('finds that the network beats the forecast when the forecast misses a strong pattern', () => {
    const r = runExperiment(events(true), {}, { testMonths: 2, seeds: 1, train: { epochs: 15 }, gateMonths: 2, minTested: 50 });
    assert.ok(r.months.length >= 2, `months: ${r.months.length}`);
    for (const m of r.months) {
      assert.ok(m.trainedOn > 0);
      assert.ok(m.blended.tested > 0);
      // The blend is picked on held-back history only, and here the network should be used.
      assert.ok(m.blend > 0, `${m.month}: blend ${m.blend}`);
      assert.ok(m.gain > 0.03, `${m.month}: gain ${m.gain}`);
    }
    assert.equal(r.verdicts.length, 1);
    assert.equal(r.verdicts[0]!.timeframe, '1h');
  });

  it('never trains on a cross whose run had not finished before the test month began', () => {
    const all = events(true);
    // Crosses whose runs finish only far in the future must not count as known history.
    const late = all.map(e => ({ ...e, labels: { ...e.labels, completeAtStart: e.candleStart + 400 * 24 * HOUR } }));
    const r = runExperiment(late, {}, { testMonths: 2, seeds: 1, train: { epochs: 5 } });
    assert.equal(r.usable, 0);
    assert.equal(r.months.length, 0);
    assert.equal(r.verdicts.length, 0);
  });

  it('says not yet when there are too few test months or crosses', () => {
    const r = runExperiment(events(false), {}, { testMonths: 1, seeds: 1, train: { epochs: 5 } });
    assert.ok(r.verdicts.every(v => !v.passed));
    assert.match(r.verdicts[0]?.reason ?? '', /test month|crosses tested/);
  });
});
