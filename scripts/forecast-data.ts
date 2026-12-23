// Shared by the offline forecast scripts (forecast-tune.ts, nn-experiment.ts): downloads the bot's finished crosses
// from the Worker's key-protected export and turns them into model events. Nothing here runs inside Cloudflare.
import { isTimeframe, type Timeframe } from '../core/config/settings.ts';
import { FEATURE_NAMES, type Features } from '../core/forecast/config.ts';
import type { EventLabels } from '../core/forecast/events.ts';
import type { LabeledEvent } from '../core/forecast/model.ts';

export const DEFAULT_BASE_URL = 'https://ema-tracker.rupangshudutta.workers.dev';
const PAGE = 500;

export const arg = (name: string): string | undefined => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
export const flag = (name: string): boolean => process.argv.includes(`--${name}`);

/**
 * The Worker to talk to: --base-url, then FORECAST_BASE_URL, then the default. An empty value counts as unset,
 * because GitHub Actions passes an unset repository variable as an empty string.
 */
export function baseUrlFromArgs(): string {
  const pick = [arg('base-url'), process.env.FORECAST_BASE_URL].map(v => v?.trim() ?? '').find(v => v !== '') ?? DEFAULT_BASE_URL;
  const url = pick.replace(/\/+$/, '');
  if (!/^https:\/\/[^/\s]+/.test(url)) fail('the base URL must start with https://');
  return url;
}

export function fail(message: string): never {
  console.error(`${process.argv[1]?.split('/').pop()?.replace(/\.ts$/, '') ?? 'script'}: ${message}`);
  process.exit(1);
}

export interface ExportEvent {
  id: string;
  symbol: string;
  timeframe: string;
  direction: string;
  candleStart: number;
  features: (number | null)[] | null;
  labels: EventLabels | null;
}

export interface Download {
  margin: number;
  tuning: Record<string, { config?: unknown } | undefined>;
  events: ExportEvent[];
}

export async function download(baseUrl: string, key: string): Promise<Download> {
  const out: Download = { margin: Number.NaN, tuning: {}, events: [] };
  let after = '';
  for (let page = 0; page < 10_000; page++) {
    const url = `${baseUrl}/api/forecast/export?limit=${PAGE}&after=${encodeURIComponent(after)}`;
    let res: Response | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await fetch(url, { headers: { authorization: `Bearer ${key}` } });
      if (res.status < 500) break;
      await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
    }
    if (!res) fail('no answer from the Worker');
    const body = (await res.json().catch(() => null)) as (Download & { next: string | null; error?: string }) | null;
    if (!res.ok || !body) fail(`download stopped on page ${page + 1}: HTTP ${res.status} ${body?.error ?? ''}`.trim());
    if (page === 0) {
      out.margin = body.margin;
      out.tuning = body.tuning ?? {};
    } else if (body.margin !== out.margin) {
      fail('the margin changed during the download: run again');
    }
    out.events.push(...body.events);
    if (!body.next) return out;
    after = body.next;
  }
  fail('too many pages');
}

/** Turns downloaded rows into model events; rows with missing parts are skipped (and counted). */
export function toEvents(rows: readonly ExportEvent[]): { byTf: Map<Timeframe, LabeledEvent[]>; skipped: number } {
  const byTf = new Map<Timeframe, LabeledEvent[]>();
  let skipped = 0;
  for (const r of rows) {
    const l = r.labels;
    if (!isTimeframe(r.timeframe) || (r.direction !== 'up' && r.direction !== 'down') || !Array.isArray(r.features) || r.features.length !== FEATURE_NAMES.length || !l || !Number.isFinite(l.mfePct) || !Number.isFinite(l.completeAtStart)) {
      skipped++;
      continue;
    }
    const features = {} as Features;
    FEATURE_NAMES.forEach((n, i) => {
      const v = r.features![i];
      features[n] = typeof v === 'number' ? v : Number.NaN;
    });
    // entry is not used by the model (moves are stored in percent), so it is not downloaded.
    const e: LabeledEvent = { symbol: r.symbol, timeframe: r.timeframe, direction: r.direction, candleStart: r.candleStart, entry: Number.NaN, features, labels: l };
    let list = byTf.get(r.timeframe);
    if (!list) byTf.set(r.timeframe, (list = []));
    list.push(e);
  }
  return { byTf, skipped };
}
