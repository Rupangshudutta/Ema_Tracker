// The neural network experiment (phase 2 of the neural network plan). Downloads the bot's finished crosses (or reads a
// saved download), then asks one question: does a small network on top of the nearest-neighbour forecast beat it on
// the newest months, scored the way a live forecast would have been? It prints the scores per month and timeframe and
// a verdict per timeframe against the plan's gate (at least 3% better in each of the last 3 months, the band holding
// 40 to 60% of actual runs, 300 or more crosses tested). It uploads nothing and changes nothing in the bot.
// Runs on GitHub Actions (.github/workflows/nn-experiment.yml) or by hand.
// Run (from the repo root, Node 24):
//   FORECAST_API_KEY=... node scripts/nn-experiment.ts
//   node scripts/nn-experiment.ts --input=crosses.json          # a download saved by forecast-tune.ts --save
// Options: --months=3 (test months), --seeds=5 (nets averaged), --epochs=40, --timeframes=15m,1h, --out=result.json,
// --summary=path (a Markdown table, e.g. $GITHUB_STEP_SUMMARY), --base-url=https://...
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { isTimeframe, TIMEFRAMES, type Timeframe } from '../core/config/settings.ts';
import { checkModelConfig, type ModelConfig } from '../core/forecast/config.ts';
import { runExperiment, type ExperimentResult } from '../core/forecast/experiment.ts';
import { DEFAULT_BASE_URL, arg, download, fail, toEvents, type Download } from './forecast-data.ts';

const key = process.env.FORECAST_API_KEY?.trim() ?? '';
const input = arg('input');
if (!input && !key) {
  console.log('nn-experiment: FORECAST_API_KEY is not set, so there is nothing to download. Add it as a repository secret and a Worker secret (README, Forecast tuning).');
  process.exit(0);
}
const baseUrl = (arg('base-url') ?? process.env.FORECAST_BASE_URL?.trim() ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
if (!/^https:\/\//.test(baseUrl)) fail('the base URL must start with https://');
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
  for (const v of r.verdicts) lines.push(`| ${v.timeframe} | ${v.months} | ${v.tested} | ${v.passed ? 'passed: worth building into the bot' : `not yet: ${v.reason}`} |`);
  if (!r.verdicts.length) lines.push('| - | - | - | not enough finished crosses yet |');
  return lines.join('\n') + '\n';
}

const md = markdown(result);
const out = arg('out');
if (out) writeFileSync(out, JSON.stringify({ margin: data.margin, ...result }, null, 2));
const summary = arg('summary');
if (summary) appendFileSync(summary, md);
else console.log(`\n${md}`);
