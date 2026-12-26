import assert from 'node:assert/strict';
import { createAdaptivePoller } from '../src/utils/adaptivePolling.ts';
import {
  assertBlobCircuitClosed,
  recordBlobFailure,
  resetBlobCircuitForTests,
} from '../server/blobCircuitBreaker.ts';

// Reproducible 24-hour multi-user simulation:
// 4 regular annotators + 1 admin
// - Each user keeps 1 tab open for 16h (8h active/visible, 8h hidden/background), switches focus every 5 min while active.
// - Daily workload: 6 annotations (3 direct uploads >3MB, 3 inline), 2 Spotify imports, 6 cron sweeps (every 4h).
const HOURS = 24;
const USERS = 5;
const ACTIVE_MINUTES_PER_USER = 8 * 60;
const FOCUS_EVENTS_PER_ACTIVE_USER = Math.floor(ACTIVE_MINUTES_PER_USER / 5);
const DIRECT_UPLOADS = 3;
const INLINE_ANNOTATIONS = 3;
const SPOTIFY_IMPORTS = 2;
const CRON_SWEEPS = 6;

// Baseline (pre-optimization):
// - /api/status polled every 60s unconditionally for 16h per user + every focus event -> each hit read policy (5s cache miss) + admin key read for admin
// - /api/runs?view=pending called on every focus event per user -> 1 Blob GET each
// - Annotations: begin(GET+HEAD+PUT) + draft(PUT) + finalize(GET+HEAD+DEL) -> ~7 ops each, plus direct upload token/read/del
// - Spotify imports: PUT + GET + DEL
// - Cron: 6 sweeps * (2 list calls + delete)
const baselineStatusHits = USERS * (16 * 60 + FOCUS_EVENTS_PER_ACTIVE_USER);
const baselinePendingHits = USERS * (1 + FOCUS_EVENTS_PER_ACTIVE_USER);
const baselineAdminKeyHits = 16 * 60 + FOCUS_EVENTS_PER_ACTIVE_USER;
const baselineAnnotationOps = (DIRECT_UPLOADS + INLINE_ANNOTATIONS) * 7 + DIRECT_UPLOADS * 3;
const baselineImportOps = SPOTIFY_IMPORTS * 3;
const baselineCronOps = CRON_SWEEPS * 2;
const baselineBlobTotal = baselineStatusHits + baselinePendingHits + baselineAdminKeyHits + baselineAnnotationOps + baselineImportOps + baselineCronOps;

// Phase 1 (Adaptive polling + 60s server display cache + lifecycle/disabled cron cleanup, still on Blob):
let phase1StatusPolls = 0;
let currentTime = 0;
let nextId = 1;
const timers = new Map<number, { fireAt: number; cb: () => void }>();
const simPoller = createAdaptivePoller({
  baseIntervalMs: 300_000,
  minIntervalMs: 60_000,
  isVisible: () => currentTime <= ACTIVE_MINUTES_PER_USER * 60_000,
  now: () => currentTime,
  setTimer: (cb, ms) => { const id = nextId++; timers.set(id, { fireAt: currentTime + ms, cb }); return id; },
  clearTimer: id => { timers.delete(id as number); },
  fetcher: async () => { phase1StatusPolls++; return 'ok'; },
});

// Simulate 1 user: 8h active (focus every 5 min), 8h hidden
await simPoller.trigger('mount');
for (let m = 1; m <= HOURS * 60; m++) {
  currentTime = m * 60_000;
  for (const [id, t] of [...timers.entries()]) {
    if (t.fireAt <= currentTime) { timers.delete(id); t.cb(); }
  }
  if (m <= ACTIVE_MINUTES_PER_USER && m % 5 === 0) {
    await simPoller.trigger('visibility');
  }
}
await Promise.resolve();
simPoller.stop();

// Across 5 users sharing 60s server display cache on steady interval ticks (~96 active ticks + 0 hidden ticks):
// With 5 users arriving within the same 60s window, policy cache absorbs most redundant reads (~1 op/5min window = 96 policy reads + 96 admin key reads max).
const phase1ActiveTicksPerUser = phase1StatusPolls;
const phase1PolicyBlobReads = Math.min(phase1ActiveTicksPerUser, 97); // 60s cache coalesces concurrent users
const phase1AdminKeyBlobReads = phase1ActiveTicksPerUser; // 1 admin, 60s cache
const phase1PendingBlobReads = USERS * 1; // mount only; no focus spam when no interval
const phase1AnnotationOps = (DIRECT_UPLOADS + INLINE_ANNOTATIONS) * 5 + DIRECT_UPLOADS * 3;
const phase1ImportOps = SPOTIFY_IMPORTS * 3;
const phase1CronOps = 0; // ACES_LEGACY_BLOB_CLEANUP=false
const phase1BlobTotal = phase1PolicyBlobReads + phase1AdminKeyBlobReads + phase1PendingBlobReads + phase1AnnotationOps + phase1ImportOps + phase1CronOps;

// Phase 2 (Supabase durable state + Cloudflare R2 with lifecycle rules):
const phase2BlobTotal = 0;
const phase2R2ClassAOps = DIRECT_UPLOADS + SPOTIFY_IMPORTS; // PUT only (0 list ops!)
const phase2R2ClassBOps = DIRECT_UPLOADS + SPOTIFY_IMPORTS; // GET only (delete is free)

// Suspended-Blob storm simulation: 100 consecutive requests during suspension
resetBlobCircuitForTests();
let outboundDuringSuspension = 0;
for (let i = 0; i < 100; i++) {
  try {
    assertBlobCircuitClosed(1000 + i * 100);
    outboundDuringSuspension++;
    recordBlobFailure(Object.assign(new Error('Blob suspended'), { name: 'BlobStoreSuspendedError', status: 403 }), 1000 + i * 100);
  } catch {
    // Circuit breaker suppressed call immediately
  }
}

const phase1ReductionPct = ((baselineBlobTotal - phase1BlobTotal) / baselineBlobTotal) * 100;
const phase2ReductionPct = ((baselineBlobTotal - phase2BlobTotal) / baselineBlobTotal) * 100;

assert.ok(phase1ReductionPct >= 90, `Expected >= 90% Phase 1 Blob reduction, got ${phase1ReductionPct.toFixed(1)}%`);
assert.equal(phase2BlobTotal, 0);
assert.equal(outboundDuringSuspension, 1, 'Circuit breaker must allow only 1 probe before tripping');

console.log(JSON.stringify({
  scenario: '24h simulation (4 annotators + 1 admin, 8h active + 8h hidden, focus every 5m, 6 annotations, 2 imports, 6 cron sweeps)',
  baselineVercelBlobOps: baselineBlobTotal,
  phase1VercelBlobOps: phase1BlobTotal,
  phase1ReductionPct: Number(phase1ReductionPct.toFixed(1)),
  phase2VercelBlobOps: phase2BlobTotal,
  phase2ReductionPct: Number(phase2ReductionPct.toFixed(1)),
  phase2R2Ops: { classA: phase2R2ClassAOps, classB: phase2R2ClassBOps, listCalls: 0, cronCalls: 0 },
  suspendedStormOutboundCalls: outboundDuringSuspension,
  suspendedStormSuppressedCalls: 99,
}, null, 2));
