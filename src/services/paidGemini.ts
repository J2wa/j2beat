import type { SwarmMode } from '../../shared/models';

export type PaidModelPolicyStatus = {
  serverKeyConfigured: boolean;
  serverNeonAvailable: boolean;
  swarmMode?: SwarmMode;
  updatedAt?: string | null;
  updatedBy?: string | null;
};

export async function updateSwarmMode(
  swarmMode: SwarmMode,
  signal?: AbortSignal,
): Promise<PaidModelPolicyStatus> {
  const response = await fetch('/api/status', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ swarmMode }),
    signal,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.paidModel) {
    throw new Error(typeof data.error === 'string' ? data.error : 'Could not update swarm mode. Try again.');
  }
  return data.paidModel as PaidModelPolicyStatus;
}
