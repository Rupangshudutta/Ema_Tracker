// Cloudflare entry point (the "receptionist"): passes every web request to the Tracker Durable Object and pokes it
// every minute so its alarm can never be lost. All logic lives in the Tracker's engine.
import { Tracker } from './tracker.ts';

export { Tracker };

// `wrangler types` only types this binding when its own pre-build check passes, so declare it here explicitly.
type WorkerEnv = Omit<Env, 'TRACKER'> & { TRACKER: DurableObjectNamespace<Tracker> };

function tracker(env: WorkerEnv): DurableObjectStub<Tracker> {
  return env.TRACKER.get(env.TRACKER.idFromName('main'));
}

/**
 * The every-minute watchdog call. Cloudflare sometimes replaces the running Tracker (a runtime update, a deploy, or
 * turning on live logs); a call that is in flight then fails with "Network connection lost." or a similar error.
 * That is retried once on a fresh stub (Cloudflare's advice for errors marked retryable) and otherwise only noted:
 * the next minute's call tries again, and the Tracker's own alarm does the work in any case.
 */
async function watchdog(env: WorkerEnv): Promise<void> {
  try {
    await tracker(env).tick();
  } catch (first) {
    if (isRetryable(first)) {
      try {
        await tracker(env).tick();
        return;
      } catch (second) {
        console.log(`[Cloudflare] WARN watchdog: ${errorText(second)} (tries again next minute)`);
        return;
      }
    }
    console.log(`[Cloudflare] WARN watchdog: ${errorText(first)} (tries again next minute)`);
  }
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isRetryable = (err: unknown): boolean => typeof err === 'object' && err !== null && (err as { retryable?: unknown }).retryable === true && (err as { overloaded?: unknown }).overloaded !== true;

export default {
  async fetch(request, env): Promise<Response> {
    return tracker(env).fetch(request);
  },

  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(watchdog(env));
  }
} satisfies ExportedHandler<WorkerEnv>;
