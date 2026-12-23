// The sideways-box label (core/forecast/chop.ts) and the previous-run feature that live and replay must share.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../core/domain/candles.ts';
import { BOX_RULES, higherBars, sidewaysBox } from '../core/forecast/chop.ts';
import { buildEvents } from '../core/forecast/dataset.ts';
import { runMfe } from '../core/forecast/events.ts';

const MIN15 = 15 * 60_000;
const T0 = Date.UTC(2026, 0, 1);

/** 15m candles from [open, high, low, close] rows, starting at midnight UTC (so 4 make one 1h candle). */
const rows = (r: readonly (readonly [number, number, number, number])[], start = T0): Candle[] =>
  r.map(([open, high, low, close], i) => ({ start: start + i * MIN15, open, high, low, close, volume: 1 }));

/** A quiet 15m candle around `mid` (range 0.2). */
const quiet = (mid: number): [number, number, number, number] => [mid, mid + 0.1, mid - 0.1, mid];

/** 40 quiet candles, a big 1h candle (100 -> 103), then `after` candles. */
function series(after: readonly (readonly [number, number, number, number])[]): Candle[] {
  const base = Array.from({ length: 40 }, () => quiet(100));
  const big: [number, number, number, number][] = [
    [100, 100.9, 99.9, 100.8],
    [100.8, 101.7, 100.7, 101.6],
    [101.6, 102.5, 101.5, 102.4],
    [102.4, 103.1, 102.3, 103]
  ];
  return rows([...base, ...big, ...after]);
}

describe('sideways box', () => {
  it('groups lower candles into whole higher candles and keeps the forming one apart', () => {
    const c = rows(Array.from({ length: 10 }, () => quiet(100)));
    const { bars, forming } = higherBars(c, MIN15, 4 * MIN15);
    assert.equal(bars.length, 2);
    assert.equal(forming?.start, T0 + 8 * MIN15, 'two of four 15m candles: still forming');
    const gap = [...c.slice(0, 2), ...c.slice(3)];
    assert.equal(higherBars(gap, MIN15, 4 * MIN15).bars.length, 1, 'a higher candle with a missing lower candle is not used');
  });

  it('finds the big 1h candle and the candles inside it (owner rule)', () => {
    const inside = Array.from({ length: 6 }, (_, i) => quiet(101.5 + (i % 2) * 0.4));
    const box = sidewaysBox(series(inside), '15m');
    assert.ok(box, 'a box');
    assert.equal(box.timeframe, '1h');
    assert.equal(box.start, T0 + 40 * MIN15);
    assert.equal(box.high, 103.1);
    assert.equal(box.low, 99.9);
    assert.equal(box.inside, 1, 'one closed 1h candle so far, the next one still forming');
    assert.ok(box.size >= BOX_RULES.bigAtLeast);
  });

  it('needs a closed candle inside first: right after the big candle there is no box yet', () => {
    assert.equal(sidewaysBox(series([quiet(101.5), quiet(101.6)]), '15m'), null);
  });

  it('ends when a close leaves the range, allows a small wick past it, not a big one', () => {
    const steady = Array.from({ length: 4 }, () => quiet(101.5));
    assert.equal(sidewaysBox(series([...steady, [101.5, 103.2, 101.4, 101.6]]), '15m')?.inside, 1, 'wick 0.1 above the high (3% of the range): inside');
    assert.equal(sidewaysBox(series([...steady, [101.5, 104, 101.4, 101.6]]), '15m'), null, 'wick 0.9 above: broken');
    assert.equal(sidewaysBox(series([...steady, [101.5, 103.2, 101.4, 103.15]]), '15m'), null, 'a close above the high: broken');
  });

  it('a candle of ordinary size is no mother candle', () => {
    const c = rows(Array.from({ length: 60 }, (_, i) => quiet(100 + (i % 2) * 0.05)));
    assert.equal(sidewaysBox(c, '15m'), null);
  });

  it('only looks back so far, and gives no label on 1m and 4h (the study found no signal there)', () => {
    const long = Array.from({ length: 4 * BOX_RULES.lookbackBars }, () => quiet(101.5));
    assert.equal(sidewaysBox(series(long), '15m'), null, 'the big candle is older than the lookback');
    const inside = Array.from({ length: 6 }, () => quiet(101.5));
    assert.equal(sidewaysBox(series(inside), '1m'), null);
    assert.equal(sidewaysBox(series(inside), '4h'), null);
  });
});

describe('previous-run feature', () => {
  it('is the best move of the previous run up to this cross, the same in replay as from candles', () => {
    const c = rows([quiet(100), [100, 101, 99.5, 100.5], [100.5, 102, 100, 101], [101, 101.2, 98, 98.5]]);
    assert.ok(Math.abs(runMfe(c, 0, 'up', 2) - 2) < 1e-9, 'highest high 102 against the 100 close');
    assert.ok(Math.abs(runMfe(c, 0, 'down', 3) - 2) < 1e-9, 'lowest low 98');
    assert.ok(Number.isNaN(runMfe(c, 2, 'up', 2)), 'no candle after the cross yet');
    // In replay every cross after the first has the previous run's value, even when that run's window was not done.
    const wave = rows(Array.from({ length: 900 }, (_, i) => quiet(100 + Math.sin(i / 6) * 2)));
    const events = buildEvents('WAVUSD', '15m', wave, { marginPct: 0.05, periods: { fast: 9, slow: 15 } });
    assert.ok(events.length > 5);
    assert.ok(events.slice(1).every(e => Number.isFinite(e.features.prev_run_mfe)), 'never empty after the first cross');
    assert.ok(events.every(e => typeof e.choppy === 'boolean'), 'each replayed cross carries its sideways reading');
  });
});
