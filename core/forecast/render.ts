// Telegram text for forecasts and the daily forecast file. Kept apart from core/app/messages.ts (the alert texts).
import { TIMEFRAME_MS, type Timeframe } from '../config/settings.ts';
import type { Direction } from '../domain/signal.ts';
import { escapeHtml } from '../notify/telegram.ts';
import type { Confidence } from './evaluate.ts';
import type { SidewaysBox } from './chop.ts';
import type { Forecast, ForecastModelInfo } from './model.ts';

export interface ChopInfo {
  /** Sideways market: the price is inside a big higher-timeframe candle's range (core/forecast/chop.ts). */
  choppy: boolean;
  /** The box behind the label; absent in readings stored before the sideways-box rule. */
  box?: SidewaysBox | null;
  /** Older trend readings, kept as information (they no longer decide the label). */
  chop: number;
  adx: number;
  crosses50: number;
}

const pct = (v: number): string => (Number.isFinite(v) ? `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}%` : '?');
const share = (v: number): string => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '?');
const priceFormat = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6 });
const price = (v: number): string => (Number.isFinite(v) ? priceFormat.format(v) : '?');

/** "45 min", "2 h 30 min", "3 d 4 h". */
export function fmtSpan(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

/** "23 Dec 13:00" in the owner's time zone (with the day: a 4h box can be from yesterday). */
function boxTime(b: SidewaysBox, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(b.start);
  const v = (t: string): string => parts.find(p => p.type === t)?.value ?? '';
  return `${v('day')} ${v('month')} ${v('hour')}:${v('minute')}`;
}

/** What the box says, in plain words: "inside the big 1h candle of 23 Dec 13:00 (0.512 to 0.538) for 3 candles". */
export function boxWords(b: SidewaysBox, timeZone: string): string {
  return `inside the big ${b.timeframe} candle of ${boxTime(b, timeZone)} (${price(b.low)} to ${price(b.high)}) for ${b.inside} candle${b.inside === 1 ? '' : 's'}`;
}

/** The label line of a choppy alert (alerts that are not choppy get no line). */
export function chopLine(c: ChopInfo | null, timeZone = 'UTC'): string {
  if (!c) return 'Market: not enough candles to judge';
  if (!c.choppy) return 'Market: not sideways';
  return c.box ? `⚠️ Market: sideways, ${boxWords(c.box, timeZone)}` : '⚠️ Market: sideways';
}

const CONFIDENCE_WORD: Record<Confidence, string> = { high: 'High', medium: 'Medium', low: 'Low' };
const CONFIDENCE_ICON: Record<Confidence, string> = { high: '🟢', medium: '🟡', low: '⚪' };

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
  /** For the clock time of a sideways box (default UTC). */
  timeZone?: string;
}

/**
 * The forecast reply, laid out to be read at a glance on a phone (owner's request of 2026-12-23): a header with the
 * coin, side, entry and confidence, then three short blocks (the whole move, the fixed window, the odds), the
 * market line and where the numbers came from. Every move is signed in the cross direction (a bearish forecast
 * shows the fall as −). The headline number of each block is bold; ranges are the 25% to 75% band.
 */
export function renderForecast(t: ForecastText): string {
  const f = t.forecast;
  const up = t.direction === 'up';
  const interval = TIMEFRAME_MS[t.timeframe];
  const side = (v: number): number => (up ? v : -v);
  const opposite = up ? 'bearish' : 'bullish';
  const span = (bars: number): string => fmtSpan(bars * interval);
  const atCap = (bars: number): boolean => bars >= t.capBars;
  const lasts = atCap(f.runBars.p50) ? `over ${span(t.capBars)}` : `about ${span(f.runBars.p50)}`;
  const lastsHigh = atCap(f.runBars.p75) ? `over ${span(t.capBars)}` : span(f.runBars.p75);
  const source =
    f.ownShare === 0
      ? `all coins (${escapeHtml(t.symbol)} has only ${f.ownEvents} past crosses on this side)`
      : `${f.neighbours} similar of ${f.ownEvents} past ${escapeHtml(t.symbol)} crosses${f.ownShare < 0.75 ? `, ${share(1 - f.ownShare)} from all coins` : ''}`;
  const market = !t.chop
    ? 'not enough candles to judge'
    : t.chop.choppy
      ? `⚠️ <b>sideways</b>${t.chop.box ? `, ${boxWords(t.chop.box, t.timeZone ?? 'UTC')}` : ''}`
      : 'not sideways';
  return [
    `🔮 <b>FORECAST</b> · <b>${escapeHtml(t.symbol)} ${t.timeframe}</b> · ${up ? '🟢 bullish' : '🔴 bearish'}${t.kind === 'realtime' ? ' · ⚡ realtime (candle still open)' : ''}`,
    `Entry <b>${price(t.entry)}</b> · Confidence ${CONFIDENCE_ICON[t.confidence]} <b>${CONFIDENCE_WORD[t.confidence]}</b>`,
    '',
    `🎯 <b>Whole move</b> (until the next ${opposite} cross)`,
    `Best ${up ? 'high' : 'low'}: <b>${pct(side(f.maxRun.p50))}</b> · range ${pct(side(f.maxRun.p25))} to ${pct(side(f.maxRun.p75))}`,
    `Lasts: <b>${lasts}</b> · range ${span(f.runBars.p25)} to ${lastsHigh}`,
    `Peak after about ${span(f.barsToPeak)} · dip against first ${pct(-side(f.dipFirst))}`,
    '',
    `⏱ <b>Next ${span(t.windowBars)}</b>`,
    `Best: <b>${pct(side(f.windowMax.p50))}</b> · close: <b>${pct(side(f.windowClose.p50))}</b>`,
    '',
    `📊 <b>Odds</b>`,
    `Reach ${up ? '+1%' : '−1%'}: <b>${share(f.reach1)}</b> · reach ${up ? '+2%' : '−2%'}: <b>${share(f.reach2)}</b>`,
    '',
    `🌊 Market: ${market}`,
    ...(f.model ? [`🧠 Model: ${modelWords(f.model)}`] : []),
    `<i>From ${source}. Ranges are the middle half of them.</i>`
  ].join('\n');
}

/** The model line of a forecast reply (owner-approved, 2026-12-23). */
function modelWords(m: ForecastModelInfo): string {
  const base = `nearest neighbours (${m.tuned ? 'tuned' : 'default'} setting)`;
  return m.neural === null ? base : `neural network on ${base}, ${share(m.neural)} of its correction`;
}

/** One CSV field: quoted when it holds a comma, quote or line break (RFC 4180). */
export function csvField(v: unknown): string {
  let s = v === null || v === undefined ? '' : typeof v === 'number' ? (Number.isFinite(v) ? String(Number(v.toFixed(4))) : '') : String(v);
  // Text that a spreadsheet would run as a formula (=, +, -, @ first) gets a leading quote mark (CSV injection).
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvRow = (values: readonly unknown[]): string => values.map(csvField).join(',');
