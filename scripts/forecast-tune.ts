// The weekly forecast tuner (phase 1 of the neural network plan). Downloads the bot's finished crosses from the
// Worker, searches the nearest-neighbour model's settings per timeframe (core/forecast/tune.ts) and, with --apply,
// uploads the settings that beat the ones in use by 2% or more on crosses the search never saw. It runs on GitHub
// Actions every week (.github/workflows/forecast-tune.yml) or by hand; nothing here runs inside Cloudflare.
//
// Needs FORECAST_API_KEY (the same value as the Worker secret) in the environment. It prints only scores and
// settings, never the crosses themselves.
// Run (from the repo root, Node 24):
//   FORECAST_API_KEY=... node scripts/forecast-tune.ts                      # tune and print, change nothing
//   FORECAST_API_KEY=... node scripts/forecast-tune.ts --apply              # tune and upload what passed
//   node scripts/forecast-tune.ts --save=crosses.json                       # also keep the download for experiments
//   node scripts/forecast-tune.ts --input=crosses.json                      # tune a saved download, offline
// Options: --base-url=https://... (default FORECAST_BASE_URL, then the URL in wrangler.jsonc), --minutes=60 (whole
// search budget), --timeframes=15m,1h, --out=result.json, --summary=path (a Markdown table, e.g. $GITHUB_STEP_SUMMARY).
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { isTimeframe, TIMEFRAMES, type Timeframe } from '../core/config/settings.ts';
import { DEFAULT_MODEL, checkModelConfig, type ModelConfig } from '../core/forecast/config.ts';
import { tuneTimeframe, type TuneResult } from '../core/forecast/tune.ts';
import { DEFAULT_BASE_URL, arg, download, fail, flag, toEvents, type Download } from './forecast-data.ts';

/** Fewer finished crosses than this on a timeframe (all coins) are not worth tuning yet. */
const MIN_EVENTS = 200;

const pct = (v: number, d = 1): string => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : '-');
const num = (v: number, d = 3): string => (Number.isFinite(v) ? v.toFixed(d) : '-');

function markdown(margin: number, results: readonly TuneResult[], applied: readonly string[] | null): string {
  const lines = [
    `## Forecast tuning (margin ${margin}%)`,
    '',
    '| Timeframe | Crosses | Tested | Loss now | Loss tuned | Gain | In range | Ranking | Result |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'
  ];
  for (const r of results) {
    const result = r.accepted ? (applied?.includes(r.timeframe) ? 'uploaded' : 'passed (not uploaded)') : `kept: ${r.reason}`;
    lines.push(`| ${r.timeframe} | ${r.events} | ${r.test.tuned.tested} | ${num(r.test.current.loss)} | ${num(r.test.tuned.loss)} | ${pct(r.gain)} | ${pct(r.test.tuned.coverage, 0)} | ${num(r.test.tuned.rank, 2)} | ${result} |`);
  }
  for (const r of results.filter(x => x.accepted)) {
    const c = r.config;
    lines.push('', `**${r.timeframe}**: features ${c.features.join(', ')}; neighbours ${c.kMin}-${c.kMax}; half-life ${c.halfLifeDays} d; plain share ${c.uniformShare}; pool prior ${c.poolPrior}; band x${c.bandScale}`);
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------------------------------------- main

const key = process.env.FORECAST_API_KEY?.trim() ?? '';
const input = arg('input');
const apply = flag('apply');
if (!input && !key) {
  // On GitHub this is the normal state until the owner adds the secret: say so and stop without failing the run.
  console.log('forecast-tune: FORECAST_API_KEY is not set, so there is nothing to download. Add it as a repository secret and a Worker secret (README, Forecast tuning).');
  process.exit(0);
}
if (apply && !key) fail('--apply needs FORECAST_API_KEY');
const baseUrl = (arg('base-url') ?? process.env.FORECAST_BASE_URL?.trim() ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
if (!/^https:\/\//.test(baseUrl)) fail('the base URL must start with https://');
const wanted = (arg('timeframes')?.split(',') ?? [...TIMEFRAMES]).filter(isTimeframe) as Timeframe[];
const minutes = Number(arg('minutes') ?? 60);
if (!(minutes > 0)) fail('--minutes must be above 0');

const data: Download = input ? (JSON.parse(readFileSync(input, 'utf8')) as Download) : await download(baseUrl, key);
const save = arg('save');
if (save) writeFileSync(save, JSON.stringify(data));
const { byTf, skipped } = toEvents(data.events);
console.log(`forecast-tune: ${data.events.length} finished crosses at margin ${data.margin}% (${skipped} skipped)`);

const todo = wanted.filter(tf => (byTf.get(tf)?.length ?? 0) >= MIN_EVENTS);
for (const tf of wanted.filter(t => !todo.includes(t))) console.log(`${tf}: ${byTf.get(tf)?.length ?? 0} crosses, need ${MIN_EVENTS} to tune`);
const started = Date.now();
const results: TuneResult[] = [];
for (const [i, tf] of todo.entries()) {
  // Each timeframe gets an equal share of the time that is left.
  const deadline = Date.now() + (minutes * 60_000 - (Date.now() - started)) / (todo.length - i);
  const stored = data.tuning[tf]?.config;
  const checked = stored === undefined ? null : checkModelConfig(stored);
  const current: ModelConfig = checked?.ok ? checked.value : DEFAULT_MODEL;
  const r = tuneTimeframe(tf, byTf.get(tf)!, current, { deadline });
  results.push(r);
  console.log(`${tf}: ${r.events} crosses, ${r.test.tuned.tested} tested, ${r.evaluations} settings tried${r.stoppedEarly ? ' (time ran out)' : ''}: gain ${pct(r.gain)}, in range ${pct(r.test.tuned.coverage, 0)} -> ${r.accepted ? 'passed' : `kept (${r.reason})`}`);
}

let applied: string[] | null = null;
const passed = results.filter(r => r.accepted);
if (apply && passed.length) {
  const models: Record<string, unknown> = {};
  for (const r of passed) {
    models[r.timeframe] = {
      config: r.config,
      metrics: { events: r.events, tested: r.test.tuned.tested, gain: r.gain, coverage: r.test.tuned.coverage, rank: Number.isFinite(r.test.tuned.rank) ? r.test.tuned.rank : null, loss: r.test.tuned.loss, currentLoss: r.test.current.loss }
    };
  }
  const res = await fetch(`${baseUrl}/api/forecast/tuning`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ margin: data.margin, tunedAt: Date.now(), models })
  });
  const body = (await res.json().catch(() => null)) as { applied?: string[]; error?: string } | null;
  if (!res.ok) fail(`upload refused: HTTP ${res.status} ${body?.error ?? ''}`.trim());
  applied = body?.applied ?? [];
  console.log(`forecast-tune: uploaded ${applied.join(', ')}`);
} else if (apply) {
  console.log('forecast-tune: no timeframe passed, nothing uploaded');
}

const md = markdown(data.margin, results, applied);
const out = arg('out');
if (out) writeFileSync(out, JSON.stringify({ margin: data.margin, results, applied }, null, 2));
const summary = arg('summary');
if (summary) appendFileSync(summary, md);
else console.log(`\n${md}`);
