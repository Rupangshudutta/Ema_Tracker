// Settings > Realtime alerts (owner's switch, 2026-12-23). On (default): everything as before. Off: realtime crosses
// are still worked out, but no REALTIME, REALTIME CANCELLED or NOT CONFIRMED message reaches Telegram; CONFIRMED
// alerts go out as usual and never mention a realtime alert that was not sent.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_SETTINGS, TIMEFRAME_MS, storedSettings, validateUserSettings } from '../core/config/settings.ts';
import { FakeWorld, MIN, makeEngine, runUntil } from './fake-world.ts';
import type { Engine } from '../core/app/engine.ts';

const TF = TIMEFRAME_MS['15m'];
const START = Date.UTC(2026, 9, 20, 3, 0, 0);
/** Sideways wave: EMA 9 and 15 cross often, and live prices make realtime crosses that sometimes reverse. */
const zigzag = (t: number): number => 100 + Math.sin((t / TF) * 0.7) * 0.6 + Math.sin(t / (3 * MIN)) * 0.15;
const CONFIRMED = /✅ <b>CONFIRMED<\/b>/;
const REALTIME = /⚡ <b>REALTIME<\/b>/;
const CANCELLED = /REALTIME CANCELLED/;
const NOT_CONFIRMED = /❌ <b>NOT CONFIRMED<\/b>/;
const MENTIONS_REALTIME = /The realtime alert/;

async function run(alerts: boolean, offAfterHours?: number): Promise<{ w: FakeWorld; engine: Engine; before: number }> {
  const w = new FakeWorld(START - 60 * MIN + 3500);
  w.coins.set('ZIGUSD', { turnover: 300e6, price: zigzag });
  const engine = makeEngine(w);
  if (!alerts && offAfterHours === undefined) assert.ok(engine.updateSettings('test', 'test', s => ({ ...s, realtime: { ...s.realtime, alerts: false } })).ok);
  await runUntil(w, engine, START + 60 * MIN);
  let before = 0;
  for (let m = 0; m < 8 * 60; m++) {
    if (offAfterHours !== undefined && m === offAfterHours * 60) {
      before = w.sent().length;
      assert.ok(engine.updateSettings('test', 'test', s => ({ ...s, realtime: { ...s.realtime, alerts: false } })).ok);
    }
    w.now += MIN;
    w.heartbeat();
    w.tick('ZIGUSD');
    await engine.wake();
    w.now += 4000;
    await engine.wake();
  }
  return { w, engine, before };
}

describe('settings: realtime.alerts', () => {
  it('defaults to on, and old stored settings without it read as on', () => {
    assert.equal(DEFAULT_USER_SETTINGS.realtime.alerts, true);
    const v = validateUserSettings({ realtime: { cancelNotes: false } });
    assert.ok(v.ok);
    if (v.ok) assert.deepEqual(v.value.realtime, { alerts: true, cancelNotes: false });
  });

  it('is left out of stored settings while on, so a Docker spare not yet rebuilt still accepts them', () => {
    assert.deepEqual(storedSettings(DEFAULT_USER_SETTINGS).realtime, { cancelNotes: true });
    const off = { ...DEFAULT_USER_SETTINGS, realtime: { alerts: false, cancelNotes: true } };
    assert.deepEqual(storedSettings(off).realtime, { alerts: false, cancelNotes: true });
    const back = validateUserSettings(storedSettings(off));
    assert.ok(back.ok && back.value.realtime.alerts === false, 'round trip keeps it off');
  });

  it('rejects anything but true or false', () => {
    const r = validateUserSettings({ realtime: { alerts: 'no' } });
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.errors.includes('realtime.alerts must be true or false'));
  });
});

describe('engine: Realtime alerts switch', () => {
  it('on (default): REALTIME alerts and their follow-ups are sent as before', async () => {
    const { w } = await run(true);
    const texts = w.sent();
    assert.ok(texts.some(t => REALTIME.test(t)), 'realtime alerts sent');
    assert.ok(texts.some(t => CONFIRMED.test(t)), 'confirmed alerts sent');
    assert.ok(texts.some(t => CANCELLED.test(t) || NOT_CONFIRMED.test(t) || MENTIONS_REALTIME.test(t)), 'follow-ups of realtime alerts sent');
  });

  it('off: only CONFIRMED alerts reach Telegram, and they never mention a realtime alert', async () => {
    const { w, engine } = await run(false);
    const texts = w.sent();
    assert.equal(texts.filter(t => REALTIME.test(t)).length, 0, 'no REALTIME');
    assert.equal(texts.filter(t => CANCELLED.test(t)).length, 0, 'no REALTIME CANCELLED');
    assert.equal(texts.filter(t => NOT_CONFIRMED.test(t)).length, 0, 'no NOT CONFIRMED');
    const confirmed = texts.filter(t => CONFIRMED.test(t));
    assert.ok(confirmed.length > 0, 'confirmed alerts still go out');
    assert.equal(confirmed.filter(t => MENTIONS_REALTIME.test(t)).length, 0, 'no line about a realtime alert');
    // The realtime cross is still tracked internally.
    const series = (engine as unknown as { series: Map<string, { rt: { alerted: unknown } | null }> }).series;
    assert.ok(series.has('ZIGUSD|15m'));
  });

  it('turned off mid-run: no new REALTIME alerts follow, confirmed ones continue', async () => {
    const { w, before } = await run(false, 4);
    const texts = w.sent();
    assert.ok(texts.slice(0, before).some(t => REALTIME.test(t)), 'realtime alerts were sent while on');
    const after = texts.slice(before);
    assert.equal(after.filter(t => REALTIME.test(t)).length, 0, 'no new REALTIME after it is off');
    assert.ok(after.some(t => CONFIRMED.test(t)), 'confirmed alerts continue');
  });
});
