import { GEMINI_KEY_HEADER, isGeminiKey } from '../../shared/geminiKey';
import { GEMINI_NEON_MODEL, type SwarmMode } from '../../shared/models';

export type PaidModelPolicyStatus = {
  regularUsersEnabled: boolean;
  allowed: boolean;
  serverKeyConfigured: boolean;
  serverNeonAvailable: boolean;
  swarmMode?: SwarmMode;
  updatedAt?: string | null;
  updatedBy?: string | null;
};

// Keep the user's credential in memory for this signed-in tab.
let personalKey: string | undefined;

export function setPaidGeminiKey(key?: string) {
  personalKey = key;
}

export function paidGeminiHeaders(model: unknown, includeForSwarm = false): Record<string, string> {
  return personalKey && (model === GEMINI_NEON_MODEL || includeForSwarm) ? { [GEMINI_KEY_HEADER]: personalKey } : {};
}

export async function checkPaidGeminiKey(key: string, signal: AbortSignal): Promise<{ neon: boolean }> {
  if (!isGeminiKey(key)) throw new Error('Enter a valid Gemini API key from Google AI Studio.');
  const response = await fetch('/api/status', {
    method: 'POST',
    headers: { [GEMINI_KEY_HEADER]: key },
    signal,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || typeof data.neon !== 'boolean') {
    throw new Error(typeof data.error === 'string' ? data.error : 'Could not check the Gemini key. Try again.');
  }
  return { neon: data.neon };
}

export async function updateRegularUsersPaidModel(
  regularUsersEnabled: boolean,
  signal?: AbortSignal,
): Promise<PaidModelPolicyStatus> {
  const response = await fetch('/api/status', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ regularUsersEnabled }),
    signal,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.paidModel || typeof data.paidModel.regularUsersEnabled !== 'boolean') {
    throw new Error(typeof data.error === 'string' ? data.error : 'Could not update paid model access. Try again.');
  }
  return data.paidModel as PaidModelPolicyStatus;
}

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
