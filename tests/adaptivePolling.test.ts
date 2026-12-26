import assert from 'node:assert/strict';
import { computeBackoffDelayMs, createAdaptivePoller, isStorageFailure } from '../src/utils/adaptivePolling.ts';

// 1. Backoff math & server Retry-After precedence
assert.equal(computeBackoffDelayMs(1), 30_000);
assert.equal(computeBackoffDelayMs(2), 60_000);
assert.equal(computeBackoffDelayMs(3), 120_000);
assert.equal(computeBackoffDelayMs(10), 900_000);
assert.equal(computeBackoffDelayMs(1, { serverRetryAfterSeconds: 300 }), 300_000);
assert.equal(computeBackoffDelayMs(1, { serverRetryAfterSeconds: 9999 }), 900_000);

assert.equal(isStorageFailure(503, {}), true);
assert.equal(isStorageFailure(429, {}), true);
assert.equal(isStorageFailure(500, { storageUnavailable: true }), true);
assert.equal(isStorageFailure(500, { code: 'STATE_RECOVERY_REQUIRED' }), true);
assert.equal(isStorageFailure(200, {}), false);

// 2. Deterministic fake clock & timer harness
let currentTime = 1_000_000;
let nextTimerId = 1;
const timers = new Map<number, { fireAt: number; cb: () => void }>();
const setTimer = (cb: () => void, ms: number) => {
  const id = nextTimerId++;
  timers.set(id, { fireAt: currentTime + ms, cb });
  return id;
};
const clearTimer = (id: unknown) => {
  timers.delete(id as number);
};
const advanceBy = async (ms: number) => {
  const target = currentTime + ms;
  while (true) {
    let soonestId: number | null = null;
    let soonestAt = Infinity;
    for (const [id, entry] of timers.entries()) {
      if (entry.fireAt <= target && entry.fireAt < soonestAt) {
        soonestId = id;
        soonestAt = entry.fireAt;
      }
    }
    if (soonestId === null) break;
    const entry = timers.get(soonestId)!;
    timers.delete(soonestId);
    currentTime = entry.fireAt;
    entry.cb();
    await Promise.resolve();
    await Promise.resolve();
  }
  currentTime = target;
};

let visible = true;
let online = true;
let enabled = true;
let calls = 0;
let unauthorizedCalls = 0;
let resolver: ((v: any) => void) | null = null;
let mode: 'ok' | 'hang' | 'suspend' | 'unauth' = 'ok';

const poller = createAdaptivePoller({
  baseIntervalMs: 300_000,
  minIntervalMs: 60_000,
  initialBackoffMs: 30_000,
  maxBackoffMs: 900_000,
  isVisible: () => visible,
  isOnline: () => online,
  isEnabled: () => enabled,
  now: () => currentTime,
  setTimer,
  clearTimer,
  onUnauthorized: () => { unauthorizedCalls++; },
  fetcher: async () => {
    calls++;
    if (mode === 'hang') return await new Promise(r => { resolver = r; });
    if (mode === 'suspend') return { storageUnavailable: true, backoffSeconds: 120 };
    if (mode === 'unauth') return { unauthorized: true };
    return 'ok';
  },
});

// Pauses when hidden, offline, or signed out
visible = false;
await poller.trigger('mount');
assert.equal(calls, 0);
visible = true; online = false;
await poller.trigger('online');
assert.equal(calls, 0);
online = true; enabled = false;
await poller.trigger('mount');
assert.equal(calls, 0);
enabled = true;

// Mount runs once and respects minIntervalMs on visibility spam
await poller.trigger('mount');
assert.equal(calls, 1);
await advanceBy(15_000);
await poller.trigger('visibility');
assert.equal(calls, 1, 'Visibility within minIntervalMs must be suppressed');

// Explicit mutation bypasses minIntervalMs
await poller.trigger('mutation');
assert.equal(calls, 2);

// Concurrent requests deduplicate into one in-flight call
mode = 'hang';
const p1 = poller.trigger('mutation');
const p2 = poller.trigger('mutation');
const p3 = poller.trigger('visibility');
assert.equal(calls, 3, 'Concurrent triggers must deduplicate');
resolver!('ok');
await Promise.all([p1, p2, p3]);
assert.equal(poller.getState().failureCount, 0);

// Normal steady interval waits 5 minutes
await advanceBy(299_000);
assert.equal(calls, 3);
mode = 'ok';
await advanceBy(1_000);
assert.equal(calls, 4);

// Storage suspension triggers exponential backoff honoring server Retry-After (120s -> 240s)
mode = 'suspend';
await poller.trigger('mutation');
assert.equal(calls, 5);
assert.equal(poller.getState().failureCount, 1);
assert.equal(poller.getState().nextRetryAt, currentTime + 120_000);

await advanceBy(60_000);
await poller.trigger('visibility');
assert.equal(calls, 5, 'Must stay suppressed during backoff window');

await advanceBy(60_000);
assert.equal(calls, 6);
assert.equal(poller.getState().failureCount, 2);
// 2nd failure doubles to max(60s, 120s) = 120s when server specifies 120s
assert.equal(poller.getState().nextRetryAt, currentTime + 120_000);

// Recovery resets failureCount and backoff
mode = 'ok';
await advanceBy(120_000);
assert.equal(calls, 7);
assert.equal(poller.getState().failureCount, 0);
assert.equal(poller.getState().nextRetryAt, null);

// 401 stops polling permanently until resetAuthAndTrigger
mode = 'unauth';
await poller.trigger('mutation');
assert.equal(unauthorizedCalls, 1);
assert.equal(poller.getState().stoppedForAuth, true);
await advanceBy(600_000);
await poller.trigger('visibility');
assert.equal(calls, 8, 'Unauthorized poller must stop');

poller.stop();
console.log('Passed adaptive polling visibility/offline/auth gating, minInterval, dedup, Retry-After backoff, recovery, and 401 stop.');
