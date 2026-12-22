// Phase 0 of the forecast plan (issue #4): downloads Delta India history for the current high-volume coins,
// replays the bot's own CONFIRMED rule over it, labels every cross and runs the walk-forward test of the forecast
// model. Prints real sample sizes and accuracy per coin, so the plan's estimates can be checked. Read-only: it
// only calls Delta's public market-data API and sends nothing anywhere.
// Run (from the repo root, Node 24):
//   node scripts/forecast-measure.ts --timeframes=15m,1h --coins=16 --margin=0.05
//   node scripts/forecast-measure.ts --symbols=BTCUSD,ETHUSD --timeframes=15m --days=180
import { SYSTEM, TIMEFRAME_MS, isTimeframe, type Timeframe } from '../core/config/settings.ts';
import { DeltaClient } from '../core/exchange/delta.ts';
import { FORECAST_RULES } from '../core/forecast/config.ts';
import { buildEvents, type ForecastEvent } from '../core/forecast/dataset.ts';
import { walkForward } from '../core/forecast/evaluate.ts';
import { contiguousSegments } from '../core/forecast/events.ts';
import { fetchHistory } from '../core/forecast/history.ts';

const arg = (name: string, fallback: string): string => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=')[1] ?? fallback;
const timeframes = arg('timeframes', '15m').split(',').filter(isTimeframe) as Timeframe[];
const margin = Number(arg('margin', '0.05'));
const coinCount = Number(arg('coins', String(SYSTEM.coins.maxWatchlistCoins)));
const minVolume = Number(arg('min-volume', '10000000'));
const daysArg = arg('days', '');
const periods = { fast: SYSTEM.signal.emaFast, slow: SYSTEM.signal.emaSlow };
const pause = (): Promise<void> => new Promise(r => setTimeout(r, 250));

const client = new DeltaClient((url, init) => fetch(url, init));
const tk = await client.tickers();
if (!tk.ok) throw new Error(`tickers failed: ${JSON.stringify(tk.error)}`);
const now = tk.serverNow;
const symbols = arg('symbols', '')
  ? arg('symbols', '').split(',')
  : tk.value.tickers
      .filter(t => t.turnoverUsd24h > minVolume && t.tradingStatus === 'operational')
      .sort((a, b) => b.turnoverUsd24h - a.turnoverUsd24h)
      .slice(0, coinCount)
      .map(t => t.symbol);

const pct = (v: number): string => (Number.isFinite(v) ? `${(v * 100).toFixed(0)}%` : '-');
const num = (v: number, d = 2): string => (Number.isFinite(v) ? v.toFixed(d) : '-');
const median = (v: number[]): number => {
  const s = v.filter(Number.isFinite).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : Number.NaN;
};

for (const tf of timeframes) {
  const days = daysArg ? Number(daysArg) : FORECAST_RULES[tf].depthDays;
  const from = now - days * 86_400_000;
  const interval = TIMEFRAME_MS[tf];
  console.log(`\n=== ${tf} · ${days} days · margin ${margin}% · ${symbols.length} coins ===`);

  const btc = await fetchHistory(client, 'BTCUSD', tf, from, now, pause);
  const btcCloseByStart = new Map(btc.candles.map(c => [c.start, c.close]));
  const all = new Map<string, ForecastEvent[]>();
  let calls = btc.calls;
  for (const symbol of symbols) {
    const h = await fetchHistory(client, symbol, tf, from, now, pause);
    calls += h.calls;
    const events: ForecastEvent[] = [];
    for (const seg of contiguousSegments(h.candles, interval)) {
      if (seg.length >= 300) events.push(...buildEvents(symbol, tf, seg, { marginPct: margin, periods, btcCloseByStart }));
    }
    all.set(symbol, events);
    const note = h.error ? ` (stopped early: ${h.error.kind})` : '';
    console.log(`${symbol.padEnd(12)} ${String(h.candles.length).padStart(7)} candles  ${String(events.length).padStart(5)} crosses${note}`);
  }

  console.log(`\nDelta calls: ${calls}\n`);
  console.log('coin         side  events  tested  median-run%  median-bars  improve  inside  brier(+1%) model/base  confidence');
  const pooledAll = [...all.values()].flat();
  for (const [symbol, events] of all) {
    for (const side of ['up', 'down'] as const) {
      const r = walkForward(events, pooledAll, side);
      const done = events.filter(e => e.direction === side && e.labels);
      console.log(
        `${symbol.padEnd(12)} ${side.padEnd(5)} ${String(r.events).padStart(6)}  ${String(r.tested).padStart(6)}  ${num(median(done.map(e => e.labels!.mfePct))).padStart(11)}  ${num(median(done.map(e => e.labels!.runBars)), 0).padStart(11)}  ${pct(r.improvement).padStart(7)}  ${pct(r.coverage).padStart(6)}  ${num(r.brier1, 3)}/${num(r.baselineBrier1, 3)}  ${r.confidence}`
      );
    }
  }
}
process.exit(0);
