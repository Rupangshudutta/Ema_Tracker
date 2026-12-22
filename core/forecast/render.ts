// Telegram text for forecasts and the daily forecast file. Kept apart from core/app/messages.ts (the alert texts).
import { TIMEFRAME_MS, type Timeframe } from '../config/settings.ts';
import type { Direction } from '../domain/signal.ts';
import { escapeHtml } from '../notify/telegram.ts';
import type { Confidence } from './evaluate.ts';
import type { Forecast } from './model.ts';

export interface ChopInfo {
  choppy: boolean;
  chop: number;
  adx: number;
  crosses50: number;
}

const pct = (v: number): string => (Number.isFinite(v) ? `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}%` : '?');
const share = (v: number): string => `${Math.round(v * 100)}%`;

/** "45 min", "2 h 30 min", "3 d 4 h". */
export function fmtSpan(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

export function chopLine(c: ChopInfo | null): string {
  if (!c) return 'Market: not enough candles to judge';
  const facts = `chop ${Number.isFinite(c.chop) ? c.chop.toFixed(0) : '?'}, ADX ${Number.isFinite(c.adx) ? c.adx.toFixed(0) : '?'}, ${c.crosses50} crosses in 50 bars`;
  return c.choppy ? `⚠️ Market: choppy (${facts})` : `Market: trending (${facts})`;
}

const CONFIDENCE_WORD: Record<Confidence, string> = { high: 'High', medium: 'Medium', low: 'Low' };

export interface ForecastText {
  symbol: string;
  timeframe: Timeframe;
  direction: Direction;
  kind: 'confirmed' | 'realtime';
  entry: number;
  forecast: Forecast;
  windowBars: number;
  capBars: number;
  confidence: Confidence;
  chop: ChopInfo | null;
}

export function renderForecast(t: ForecastText): string {
  const f = t.forecast;
  const interval = TIMEFRAME_MS[t.timeframe];
  const opposite = t.direction === 'up' ? 'bearish' : 'bullish';
  const word = t.direction === 'up' ? 'bullish' : 'bearish';
  const span = (bars: number, capped = false): string => (capped ? `over ${fmtSpan(bars * interval)}` : `about ${fmtSpan(bars * interval)}`);
  const lastsLong = f.runBars.p50 >= t.capBars;
  const source =
    f.ownShare === 0
      ? `from all coins (${escapeHtml(t.symbol)} has ${f.ownEvents} past crosses on this side)`
      : `${f.neighbours} similar of ${f.ownEvents} ${escapeHtml(t.symbol)} crosses${f.ownShare < 0.75 ? `, ${share(1 - f.ownShare)} from all coins` : ''}`;
  return [
    `📈 <b>Forecast</b> · <b>${escapeHtml(t.symbol)} ${t.timeframe}</b> ${word}${t.kind === 'realtime' ? ' (realtime, candle still open)' : ''} · entry ${t.entry.toPrecision(6).replace(/\.?0+$/, '')}`,
    `Before the next ${opposite} cross: likely ${t.direction === 'up' ? 'high' : 'low'} ${pct(t.direction === 'up' ? f.maxRun.p50 : -f.maxRun.p50)} (range ${pct(t.direction === 'up' ? f.maxRun.p25 : -f.maxRun.p25)} to ${pct(t.direction === 'up' ? f.maxRun.p75 : -f.maxRun.p75)})`,
    `Next ${fmtSpan(t.windowBars * interval)}: likely best ${pct(t.direction === 'up' ? f.windowMax.p50 : -f.windowMax.p50)} · likely close ${pct(t.direction === 'up' ? f.windowClose.p50 : -f.windowClose.p50)}`,
    `How long: ${word} side likely lasts ${span(f.runBars.p50, lastsLong)} (range ${fmtSpan(f.runBars.p25 * interval)} to ${f.runBars.p75 >= t.capBars ? `over ${fmtSpan(t.capBars * interval)}` : fmtSpan(f.runBars.p75 * interval)}) · peak after ${span(f.barsToPeak)}`,
    `Reach ${t.direction === 'up' ? '+1%' : '−1%'}: ${share(f.reach1)} · ${t.direction === 'up' ? '+2%' : '−2%'}: ${share(f.reach2)} · typical move against first ${pct(t.direction === 'up' ? -f.dipFirst : f.dipFirst)}`,
    chopLine(t.chop),
    `Confidence: ${CONFIDENCE_WORD[t.confidence]} · ${source}`
  ].join('\n');
}

/** One CSV field: quoted when it holds a comma, quote or line break (RFC 4180). */
export function csvField(v: unknown): string {
  let s = v === null || v === undefined ? '' : typeof v === 'number' ? (Number.isFinite(v) ? String(Number(v.toFixed(4))) : '') : String(v);
  // Text that a spreadsheet would run as a formula (=, +, -, @ first) gets a leading quote mark (CSV injection).
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvRow = (values: readonly unknown[]): string => values.map(csvField).join(',');
