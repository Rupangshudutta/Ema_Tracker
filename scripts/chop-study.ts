// Real-data study of the choppy-market label (issue: nearly every alert said choppy). Downloads Delta India history
// for the busiest coins, replays the bot's own CONFIRMED rule, and for every cross compares:
//   - the old label (Choppiness 14 > 61.8 OR ADX 14 < 20 OR 4+ crosses in 50 candles), and each of its three tests
//   - the owner's sideways-box rule (core/forecast/chop.ts) with several settings
// Both are computed exactly as the live alert does: from the 150 candles that end at the cross candle. For each label
// it prints how often it fires and how the flagged crosses did afterwards next to the rest (the label is only useful
// if flagged crosses really move less). Moves are in ATR units (move / ATR 14 %), so coins and quiet or wild weeks
// compare. Read-only: it only calls Delta's public market-data API.
// Run (Node 24, repo root):  node scripts/chop-study.ts --coins=10 --timeframes=5m,15m,1h
import { SYSTEM, TIMEFRAME_MS, isTimeframe, type Timeframe } from '../core/config/settings.ts';
import { DeltaClient } from '../core/exchange/delta.ts';
import { BOX_RULES, sidewaysBox, type BoxRules } from '../core/forecast/chop.ts';
import { FORECAST_RULES } from '../core/forecast/config.ts';
import { contiguousSegments, labelCross, replayCrosses } from '../core/forecast/events.ts';
import { fetchHistory } from '../core/forecast/history.ts';
import { atr } from '../core/forecast/indicators.ts';
import { chopInfo } from '../core/forecast/service.ts';

const arg = (name: string, fallback: string): string => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=')[1] ?? fallback;
const DAYS: Record<Timeframe, number> = { '1m': 10, '3m': 30, '5m': 45, '15m': 180, '30m': 365, '1h': 365, '4h': 365 };
const timeframes = arg('timeframes', '1m,3m,5m,15m,30m,1h,4h').split(',').filter(isTimeframe) as Timeframe[];
const margin = Number(arg('margin', '0.05'));
const coinCount = Number(arg('coins', '10'));
const summaryPath = arg('summary', '');
const pair = { fast: SYSTEM.signal.emaFast, slow: SYSTEM.signal.emaSlow };
const TAIL = SYSTEM.signal.candleHistory;
const pause = (): Promise<void> => new Promise(r => setTimeout(r, 200));

interface Row {
  flags: Record<string, boolean>;
  mfeAtr: number;
  closeAtr: number;
  runBars: number;
}

// Higher timeframes tried as the box for each alert timeframe (150 lower candles must hold a few of them).
const DAY = 86_400_000;
const BOX_CHOICES: Record<Timeframe, { label: string; ms: number }[]> = {
  '1m': [{ label: '5m', ms: TIMEFRAME_MS['5m'] }, { label: '15m', ms: TIMEFRAME_MS['15m'] }],
  '3m': [{ label: '15m', ms: TIMEFRAME_MS['15m'] }, { label: '1h', ms: TIMEFRAME_MS['1h'] }],
  '5m': [{ label: '15m', ms: TIMEFRAME_MS['15m'] }, { label: '1h', ms: TIMEFRAME_MS['1h'] }],
  '15m': [{ label: '1h', ms: TIMEFRAME_MS['1h'] }, { label: '4h', ms: TIMEFRAME_MS['4h'] }],
  '30m': [{ label: '1h', ms: TIMEFRAME_MS['1h'] }, { label: '4h', ms: TIMEFRAME_MS['4h'] }],
  '1h': [{ label: '4h', ms: TIMEFRAME_MS['4h'] }, { label: '1d', ms: DAY }],
  '4h': [{ label: '1d', ms: DAY }]
};
const variants = (tf: Timeframe): Record<string, { rules: BoxRules; higher: { label: string; ms: number } }> => {
  const out: Record<string, { rules: BoxRules; higher: { label: string; ms: number } }> = {};
  for (const higher of BOX_CHOICES[tf]) {
    for (const big of [1.5, 2]) for (const inside of [1, 2]) for (const tol of [0, 0.1]) {
      out[`box ${higher.label} big>=${big} inside>=${inside} wick${tol}`] = { rules: { ...BOX_RULES, bigAtLeast: big, minInside: inside, wickTolerance: tol }, higher };
    }
  }
  return out;
};

/** Mann-Whitney z of flagged vs the rest (negative = flagged crosses ran less far); |z| above 2 is unlikely to be luck. */
function mannWhitneyZ(a: readonly number[], b: readonly number[]): number {
  const all = [...a.map(v => ({ v, g: 0 })), ...b.map(v => ({ v, g: 1 }))].filter(x => Number.isFinite(x.v)).sort((x, y) => x.v - y.v);
  const n1 = all.filter(x => x.g === 0).length;
  const n2 = all.length - n1;
  if (!n1 || !n2) return Number.NaN;
  let rankSum = 0;
  for (let i = 0; i < all.length; ) {
    let j = i;
    while (j + 1 < all.length && all[j + 1]!.v === all[i]!.v) j++;
    for (let k = i; k <= j; k++) if (all[k]!.g === 0) rankSum += (i + j) / 2 + 1;
    i = j + 1;
  }
  const u = rankSum - (n1 * (n1 + 1)) / 2;
  return (u - (n1 * n2) / 2) / Math.sqrt((n1 * n2 * (n1 + n2 + 1)) / 12);
}

const client = new DeltaClient((url, init) => fetch(url, init));
const tk = await client.tickers();
if (!tk.ok) throw new Error(`Delta tickers failed: ${JSON.stringify(tk.error)}`);
const now = tk.serverNow;
const symbols = tk.value.tickers
  .filter(t => t.turnoverUsd24h > 10_000_000 && t.tradingStatus === 'operational')
  .sort((a, b) => b.turnoverUsd24h - a.turnoverUsd24h)
  .slice(0, coinCount)
  .map(t => t.symbol);

const out: string[] = [`# Choppy label study`, ``, `Delta India, ${new Date(now).toISOString()}, margin ${margin}%, coins: ${symbols.join(', ')}`, ``];
const median = (v: number[]): number => {
  const s = v.filter(Number.isFinite).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : Number.NaN;
};
const f2 = (v: number): string => (Number.isFinite(v) ? v.toFixed(2) : '-');
const pc = (a: number, b: number): string => (b ? `${((100 * a) / b).toFixed(0)}%` : '-');

for (const tf of timeframes) {
  const interval = TIMEFRAME_MS[tf];
  const rules = FORECAST_RULES[tf];
  const rows: Row[] = [];
  let candlesTotal = 0;
  for (const symbol of symbols) {
    const h = await fetchHistory(client, symbol, tf, now - DAYS[tf] * 86_400_000, now, pause);
    candlesTotal += h.candles.length;
    for (const seg of contiguousSegments(h.candles, interval)) {
      if (seg.length < 400) continue;
      const crosses = replayCrosses(seg, pair, margin);
      const atr14 = atr(seg, 14);
      for (let n = 0; n < crosses.length; n++) {
        const c = crosses[n]!;
        if (c.index < 250) continue;
        const next = crosses.slice(n + 1).find(x => x.direction !== c.direction)?.index ?? null;
        const labels = labelCross(seg, c, next, rules);
        if (!labels) continue;
        const tail = seg.slice(Math.max(0, c.index - TAIL + 1), c.index + 1);
        const old = chopInfo(tail, tf, pair, margin);
        const atrPct = (atr14[c.index]! / seg[c.index]!.close) * 100;
        const oldAny = (old?.chop ?? 0) > 61.8 || (old?.adx ?? 100) < 20 || (old?.crosses50 ?? 0) >= 4;
        const flags: Record<string, boolean> = {
          'old: any of the three (label until now)': oldAny,
          'old: Choppiness > 61.8': (old?.chop ?? 0) > 61.8,
          'old: ADX < 20': (old?.adx ?? 100) < 20,
          'old: 4+ crosses in 50': (old?.crosses50 ?? 0) >= 4,
          'old without ADX (Choppiness > 61.8 or 4+ crosses)': (old?.chop ?? 0) > 61.8 || (old?.crosses50 ?? 0) >= 4
        };
        for (const [name, v] of Object.entries(variants(tf))) flags[name] = sidewaysBox(tail, tf, v.rules, v.higher) !== null;
        rows.push({ flags, mfeAtr: labels.mfePct / atrPct, closeAtr: labels.windowClosePct / atrPct, runBars: labels.runBars });
      }
    }
  }
  out.push(`## ${tf}, ${DAYS[tf]} days, ${candlesTotal} candles, ${rows.length} crosses`, '');
  out.push('| label | fires | flagged: median max run (ATR) | rest: median max run (ATR) | z (max run) | flagged: runs under 1 ATR | rest: under 1 ATR | flagged: median window close (ATR) | rest | flagged: median bars | rest |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|');
  const names = rows.length ? Object.keys(rows[0]!.flags) : [];
  for (const name of names) {
    const on = rows.filter(r => r.flags[name]);
    const off = rows.filter(r => !r.flags[name]);
    const dud = (list: Row[]): number => list.filter(r => r.mfeAtr < 1).length;
    out.push(
      `| ${name} | ${pc(on.length, rows.length)} (${on.length}) | ${f2(median(on.map(r => r.mfeAtr)))} | ${f2(median(off.map(r => r.mfeAtr)))} | ${f2(mannWhitneyZ(on.map(r => r.mfeAtr), off.map(r => r.mfeAtr)))} | ${pc(dud(on), on.length)} | ${pc(dud(off), off.length)} | ${f2(median(on.map(r => r.closeAtr)))} | ${f2(median(off.map(r => r.closeAtr)))} | ${median(on.map(r => r.runBars))} | ${median(off.map(r => r.runBars))} |`
    );
  }
  out.push('');
  console.log(out.slice(-names.length - 4).join('\n'));
}

if (summaryPath) {
  const { appendFileSync } = await import('node:fs');
  appendFileSync(summaryPath, `${out.join('\n')}\n`);
}
console.log('\n----- full result -----\n' + out.join('\n'));
process.exit(0);
