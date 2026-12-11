import type { StudioMode, StudioModeChange, SwarmMode } from '../../shared/models';

export type PaidModelPolicyStatus = {
  serverKeyConfigured: boolean;
  serverNeonAvailable: boolean;
  swarmMode?: SwarmMode;
  disabledModes?: StudioMode[];
  updatedAt?: string | null;
  updatedBy?: string | null;
};

async function updateModeSettings(
  change: { swarmMode: SwarmMode } | { modeAvailability: StudioModeChange },
  signal?: AbortSignal,
): Promise<PaidModelPolicyStatus> {
  const response = await fetch('/api/status', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(change),
    signal,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.paidModel) {
    throw new Error(typeof data.error === 'string' ? data.error : 'Could not update Studio mode settings. Try again.');
  }
  return data.paidModel as PaidModelPolicyStatus;
}

export function updateSwarmMode(swarmMode: SwarmMode, signal?: AbortSignal) {
  return updateModeSettings({ swarmMode }, signal);
}

export function updateStudioModeAvailability(modeAvailability: StudioModeChange) {
  return updateModeSettings({ modeAvailability });
}
