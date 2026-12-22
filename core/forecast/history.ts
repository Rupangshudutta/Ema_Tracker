// Paged history download from Delta (up to 2,000 candles per call), newest page first. Used by the measuring
// script now and by the backfill job later. Each call goes through the caller's DeltaClient (and its budget).
import { TIMEFRAME_MS, type Timeframe } from '../config/settings.ts';
import type { Candle } from '../domain/candles.ts';
import type { DeltaClient, DeltaFailure } from '../exchange/delta.ts';

export const DELTA_MAX_CANDLES = 2000;

export interface HistoryResult {
  candles: Candle[];
  calls: number;
  error: DeltaFailure | null;
}

/**
 * Closed candles from `fromMs` up to `nowMs`, ascending, de-duplicated. Stops early on an error (returning what it
 * has) or when Delta returns an empty page (before the listing date). `pause` runs between calls.
 */
export async function fetchHistory(client: DeltaClient, symbol: string, tf: Timeframe, fromMs: number, nowMs: number, pause: () => Promise<void> = async () => {}): Promise<HistoryResult> {
  const interval = TIMEFRAME_MS[tf];
  const byStart = new Map<number, Candle>();
  let end = nowMs;
  let calls = 0;
  while (end > fromMs) {
    if (calls > 0) await pause();
    const r = await client.candles(symbol, tf, DELTA_MAX_CANDLES - 2, end);
    calls++;
    if (!r.ok) return { candles: finish(byStart, interval, nowMs, fromMs), calls, error: r.error };
    const page = r.value.filter(c => Number.isFinite(c.start));
    if (!page.length) break;
    let oldest = Number.POSITIVE_INFINITY;
    for (const c of page) {
      byStart.set(c.start, c);
      oldest = Math.min(oldest, c.start);
    }
    if (oldest >= end) break;
    end = oldest;
  }
  return { candles: finish(byStart, interval, nowMs, fromMs), calls, error: null };
}

function finish(byStart: Map<number, Candle>, interval: number, nowMs: number, fromMs: number): Candle[] {
  return [...byStart.values()].filter(c => c.start >= fromMs && c.start + interval <= nowMs).sort((a, b) => a.start - b.start);
}
