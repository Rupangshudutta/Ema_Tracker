// The neural network experiment (phase 2 of the neural network plan). Downloads the bot's finished crosses (or reads a
// saved download), then asks one question: does a small network on top of the nearest-neighbour forecast beat it on
// the newest months, scored the way a live forecast would have been? It prints the scores per month and timeframe and
// a verdict per timeframe against the plan's gate (at least 3% better in each of the last 3 months, the band holding
// 40 to 60% of actual runs, 300 or more crosses tested). With --apply it then trains the network on every finished
// cross and uploads it for the timeframes that passed (phase 4); the bot uses it only while the Neural network switch
// in the Forecast models panel is on. Without --apply it changes nothing in the bot.
// Runs on GitHub Actions (.github/workflows/nn-experiment.yml) or by hand.
// Run (from the repo root, Node 24):
//   FORECAST_API_KEY=... node scripts/nn-experiment.ts                  # test and print, change nothing
//   FORECAST_API_KEY=... node scripts/nn-experiment.ts --apply          # test, then upload what passed
//   node scripts/nn-experiment.ts --input=crosses.json          # a download saved by forecast-tune.ts --save
// Options: --months=3 (test months), --seeds=5 (nets averaged), --epochs=40, --timeframes=15m,1h, --out=result.json,
// --summary=path (a Markdown table, e.g. $GITHUB_STEP_SUMMARY), --base-url=https://...
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { isTimeframe, TIMEFRAMES, type Timeframe } from '../core/config/settings.ts';
import { checkModelConfig, type ModelConfig } from '../core/forecast/config.ts';
import { runExperiment, trainFinal, type ExperimentResult } from '../core/forecast/experiment.ts';
import { roundModel } from '../core/forecast/nn.ts';
import { arg, baseUrlFromArgs, download, fail, flag, toEvents, type Download } from './forecast-data.ts';

const key = process.env.FORECAST_API_KEY?.trim() ?? '';
const input = arg('input');
const apply = flag('apply');
if (!input && !key) {
  console.log('nn-experiment: FORECAST_API_KEY is not set, so there is nothing to download. Add it as a repository secret and a Worker secret (README, Forecast tuning).');
  process.exit(0);
}
if (apply && !key) fail('--apply needs FORECAST_API_KEY');
const baseUrl = baseUrlFromArgs();
const whole = (name: string, fallback: number, max: number): number => {
  const v = Number(arg(name) ?? fallback);
  if (!Number.isInteger(v) || v < 1 || v > max) fail(`--${name} must be a whole number from 1 to ${max}`);
  return v;
};
const months = whole('months', 3, 12);
const seeds = whole('seeds', 5, 20);
const epochs = whole('epochs', 40, 500);
const wanted = (arg('timeframes')?.split(',') ?? [...TIMEFRAMES]).filter(isTimeframe) as Timeframe[];

const data: Download = input ? (JSON.parse(readFileSync(input, 'utf8')) as Download) : await download(baseUrl, key);
const { byTf, skipped } = toEvents(data.events);
const events = wanted.flatMap(tf => byTf.get(tf) ?? []);
console.log(`nn-experiment: ${events.length} finished crosses at margin ${data.margin}% (${skipped} skipped)`);

// Compare with what the bot forecasts today: the tuned settings where there are some, the defaults otherwise.
const configs: Partial<Record<Timeframe, ModelConfig>> = {};
for (const tf of wanted) {
  const stored = data.tuning[tf]?.config;
  const checked = stored === undefined ? null : checkModelConfig(stored);
  if (checked?.ok) configs[tf] = checked.value;
}

const started = Date.now();
const result = runExperiment(events, configs, { testMonths: months, seeds, train: { epochs } });
console.log(`nn-experiment: ${result.usable} crosses had a nearest-neighbour forecast; took ${Math.round((Date.now() - started) / 1000)} s`);

// Phase 4: train on every finished cross and upload, one timeframe per call, only where the test passed.
const uploaded: string[] = [];
const passed = result.verdicts.filter(v => v.passed);
if (apply && passed.length) {
  const trainedAt = Date.now();
  const final = trainFinal(events, configs, trainedAt, { seeds, train: { epochs } });
  if (!final) fail('too few finished crosses to train the final network');
  for (const v of passed) {
    const blend = final.blends[v.timeframe] ?? 0;
    if (!(blend > 0)) {
      console.log(`nn-experiment: ${v.timeframe} passed, but the final network adds nothing on the newest crosses: not uploaded`);
      continue;
    }
    const body = {
      timeframe: v.timeframe,
      margin: data.margin,
      trainedAt,
      blend,
      metrics: { events: result.usable, tested: v.tested, months: v.months, gain: v.gain, coverage: v.coverage, rank: Number.isFinite(v.rank) ? v.rank : null },
      model: roundModel(final.model)
    };
    const res = await fetch(`${baseUrl}/api/forecast/neural`, { method: 'PUT', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const answer = (await res.json().catch(() => null)) as { error?: string } | null;
    if (!res.ok) fail(`${v.timeframe} upload refused: HTTP ${res.status} ${answer?.error ?? ''}`.trim());
    uploaded.push(v.timeframe);
  }
  console.log(`nn-experiment: uploaded ${uploaded.join(', ') || 'nothing'}`);
} else if (apply) {
  console.log('nn-experiment: no timeframe passed, nothing uploaded');
}

const pct = (v: number, d = 1): string => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : '-');
const num = (v: number, d = 3): string => (Number.isFinite(v) ? v.toFixed(d) : '-');

function markdown(r: ExperimentResult): string {
  const lines = [
    `## Neural network experiment (margin ${data.margin}%)`,
    '',
    'Loss is the average forecast error of the max run (lower is better). Gain compares the network blend with the nearest-neighbour model.',
    '',
    '| Month | Timeframe | Trained on | Tested | Loss kNN | Loss net | Loss blend | Blend | Gain | In range | Ranking |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'
  ];
  for (const m of r.months) {
    lines.push(`| ${m.month} | ${m.timeframe} | ${m.trainedOn} | ${m.blended.tested} | ${num(m.knn.loss)} | ${num(m.nn.loss)} | ${num(m.blended.loss)} | ${m.blend} | ${pct(m.gain)} | ${pct(m.blended.coverage, 0)} | ${num(m.blended.rank, 2)} |`);
  }
  lines.push('', '| Timeframe | Months | Tested | Verdict |', '| --- | --- | --- | --- |');
  for (const v of r.verdicts) lines.push(`| ${v.timeframe} | ${v.months} | ${v.tested} | ${v.passed ? (uploaded.includes(v.timeframe) ? 'passed: uploaded' : 'passed (not uploaded)') : `not yet: ${v.reason}`} |`);
  if (!r.verdicts.length) lines.push('| - | - | - | not enough finished crosses yet |');
  return lines.join('\n') + '\n';
}

const md = markdown(result);
const out = arg('out');
if (out) writeFileSync(out, JSON.stringify({ margin: data.margin, ...result, uploaded }, null, 2));
const summary = arg('summary');
// Also in the log, so the result can be read where the job summary is not shown (e.g. through the API).
if (summary) appendFileSync(summary, md);
console.log(`\n${md}`);
