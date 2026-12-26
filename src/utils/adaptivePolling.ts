export type PollTriggerReason = 'mount' | 'interval' | 'visibility' | 'online' | 'mutation';

export type PollResult =
  | 'ok'
  | {
      storageUnavailable?: boolean;
      backoffSeconds?: number;
      unauthorized?: boolean;
      transientError?: boolean;
    };

export type AdaptivePollerState = {
  inFlight: boolean;
  failureCount: number;
  nextRetryAt: number | null;
  lastSuccessAt: number | null;
  stoppedForAuth: boolean;
};

export type AdaptivePollerOptions = {
  fetcher: (signal: AbortSignal, reason: PollTriggerReason) => Promise<PollResult>;
  baseIntervalMs: number;
  minIntervalMs: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  isVisible?: () => boolean;
  isOnline?: () => boolean;
  isEnabled?: () => boolean;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  onUnauthorized?: () => void;
  onStateChange?: (state: AdaptivePollerState) => void;
};

export function computeBackoffDelayMs(
  failureCount: number,
  options: {
    initialBackoffMs?: number;
    maxBackoffMs?: number;
    serverRetryAfterSeconds?: number;
  } = {},
): number {
  const initial = options.initialBackoffMs ?? 30_000;
  const max = options.maxBackoffMs ?? 900_000;
  const exponent = Math.max(0, failureCount - 1);
  const exponential = Math.min(max, initial * (2 ** exponent));
  const serverMs = typeof options.serverRetryAfterSeconds === 'number' && Number.isFinite(options.serverRetryAfterSeconds) && options.serverRetryAfterSeconds > 0
    ? Math.ceil(options.serverRetryAfterSeconds * 1000)
    : 0;
  return Math.max(exponential, Math.min(max, serverMs));
}

export function isStorageFailure(status: number, body: unknown): boolean {
  if (status === 429 || status === 503) return true;
  if (!body || typeof body !== 'object') return false;
  const record = body as { storageUnavailable?: unknown; code?: unknown };
  if (record.storageUnavailable === true) return true;
  return typeof record.code === 'string' && /^(?:STORAGE_|STATE_RECOVERY_REQUIRED|ANNOTATION_STORAGE)/.test(record.code);
}

export function createAdaptivePoller(options: AdaptivePollerOptions) {
  const initialBackoffMs = options.initialBackoffMs ?? 30_000;
  const maxBackoffMs = options.maxBackoffMs ?? 900_000;
  const now = options.now ?? (() => Date.now());
  const isVisible = options.isVisible ?? (() => typeof document === 'undefined' ? true : !document.hidden);
  const isOnline = options.isOnline ?? (() => typeof navigator === 'undefined' ? true : navigator.onLine !== false);
  const isEnabled = options.isEnabled ?? (() => true);
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let timer: unknown = null;
  let controller: AbortController | null = null;
  let inFlight: Promise<boolean> | null = null;
  let disposed = false;
  let failureCount = 0;
  let nextRetryAt: number | null = null;
  let lastSuccessAt: number | null = null;
  let stoppedForAuth = false;

  const snapshot = (): AdaptivePollerState => ({
    inFlight: Boolean(inFlight),
    failureCount,
    nextRetryAt,
    lastSuccessAt,
    stoppedForAuth,
  });

  const emitState = () => {
    options.onStateChange?.(snapshot());
  };

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const scheduleNext = (delayMs: number) => {
    cancelTimer();
    if (disposed || stoppedForAuth || delayMs <= 0) return;
    if (!isEnabled() || !isVisible() || !isOnline()) return;
    timer = setTimer(() => {
      timer = null;
      void trigger('interval');
    }, delayMs);
  };

  const scheduleSteady = () => {
    if (options.baseIntervalMs <= 0) {
      cancelTimer();
      return;
    }
    scheduleNext(options.baseIntervalMs);
  };

  const applyBackoff = (serverRetryAfterSeconds?: number) => {
    failureCount++;
    const delay = computeBackoffDelayMs(failureCount, {
      initialBackoffMs,
      maxBackoffMs,
      serverRetryAfterSeconds,
    });
    nextRetryAt = now() + delay;
    emitState();
    scheduleNext(delay);
  };

  const trigger = (reason: PollTriggerReason): Promise<boolean> => {
    if (disposed) return Promise.resolve(false);
    if (!isEnabled()) {
      cancelTimer();
      return Promise.resolve(false);
    }
    if (stoppedForAuth && reason !== 'mutation') {
      cancelTimer();
      return Promise.resolve(false);
    }
    if (stoppedForAuth && reason === 'mutation') {
      stoppedForAuth = false;
    }
    if (!isOnline() && reason !== 'mutation') {
      cancelTimer();
      return Promise.resolve(false);
    }
    if (!isVisible() && reason !== 'mutation') {
      cancelTimer();
      return Promise.resolve(false);
    }
    if (inFlight) return inFlight;

    const current = now();
    if (reason !== 'mutation') {
      if (nextRetryAt !== null && current < nextRetryAt) {
        scheduleNext(nextRetryAt - current);
        return Promise.resolve(false);
      }
      if (lastSuccessAt !== null && current - lastSuccessAt < options.minIntervalMs) {
        const remaining = options.baseIntervalMs > 0
          ? Math.max(options.baseIntervalMs, options.minIntervalMs - (current - lastSuccessAt))
          : 0;
        if (remaining > 0 && timer === null) scheduleNext(remaining);
        return Promise.resolve(false);
      }
    }

    cancelTimer();
    const requestController = new AbortController();
    controller = requestController;

    const run = (async () => {
      try {
        const result = await options.fetcher(requestController.signal, reason);
        if (disposed || requestController.signal.aborted) return false;
        if (result === 'ok') {
          failureCount = 0;
          nextRetryAt = null;
          lastSuccessAt = now();
          emitState();
          scheduleSteady();
          return true;
        }
        if (result.unauthorized) {
          stoppedForAuth = true;
          cancelTimer();
          emitState();
          options.onUnauthorized?.();
          return false;
        }
        applyBackoff(result.backoffSeconds);
        return false;
      } catch {
        if (disposed || requestController.signal.aborted) return false;
        applyBackoff();
        return false;
      } finally {
        if (controller === requestController) controller = null;
        if (inFlight === run) inFlight = null;
        if (!disposed) emitState();
      }
    })();

    inFlight = run;
    emitState();
    return run;
  };

  return {
    trigger,
    handleVisibilityOrOnline(reason: 'visibility' | 'online') {
      if (disposed || !isEnabled()) return;
      if (!isVisible() || !isOnline()) {
        cancelTimer();
        return;
      }
      void trigger(reason);
    },
    pause() {
      cancelTimer();
      controller?.abort();
    },
    resume() {
      if (disposed || !isEnabled() || !isVisible() || !isOnline() || stoppedForAuth) return;
      if (nextRetryAt !== null && now() < nextRetryAt) {
        scheduleNext(nextRetryAt - now());
        return;
      }
      void trigger('visibility');
    },
    resetAuthAndTrigger() {
      stoppedForAuth = false;
      failureCount = 0;
      nextRetryAt = null;
      return trigger('mutation');
    },
    stop() {
      disposed = true;
      cancelTimer();
      controller?.abort();
      inFlight = null;
    },
    getState: snapshot,
  };
}
