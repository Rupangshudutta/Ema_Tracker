// The one thing the notebook needs from a database. Two implementations:
//   Cloudflare  Durable Object SQLite (runtimes/cloudflare/tracker.ts)
//   Docker      node:sqlite (runtimes/docker/sqlite.ts)
// Both are synchronous SQLite, so the same SQL and the same Store code run on either.

export type SqlValue = string | number | null;

/** Rows read and written on one UTC day, as Cloudflare counts them for its free plan's daily limits. */
export interface SqlUsage {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  read: number;
  written: number;
}

export interface SqlDriver {
  /** Runs one statement and returns its rows (empty for writes). */
  all<T>(sql: string, ...params: SqlValue[]): T[];
  /** Runs one write statement; true when it changed at least one row. */
  run(sql: string, ...params: SqlValue[]): boolean;
  /** Runs `fn` atomically and rolls back if it throws. `fn` must be synchronous (no awaits inside). */
  transaction<T>(fn: () => T): T;
  /** Today's metered rows (Cloudflare only; Docker has no such limit). */
  usage?(now: number): SqlUsage;
  /** Carries today's count over a restart (the meter itself lives in memory). */
  restoreUsage?(u: SqlUsage): void;
}

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
