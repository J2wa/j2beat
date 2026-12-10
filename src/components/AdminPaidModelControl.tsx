import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import type { SwarmMode } from '../../shared/models';
import { updateRegularUsersPaidModel, updateSwarmMode, type PaidModelPolicyStatus } from '../services/paidGemini';

const SWARM_MODES: { id: SwarmMode; label: string; hint: string }[] = [
  { id: 'balanced', label: 'Balanced Swarm', hint: '3 parallel listeners + Neon orchestrator' },
  { id: 'budget', label: 'Budget Swarm', hint: 'Combined listener + Neon orchestrator' },
  { id: 'legacy', label: 'Legacy', hint: 'Original sequential pipeline' },
];

export function AdminPaidModelControl({
  status,
  onChange,
  disabled,
}: {
  status: PaidModelPolicyStatus | null;
  onChange: (next: PaidModelPolicyStatus) => void;
  disabled?: boolean;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  if (!status) return null;

  const enabled = status.regularUsersEnabled;
  const activeMode: SwarmMode = status.swarmMode ?? 'balanced';

  async function toggle() {
    if (saving || disabled) return;
    setSaving(true);
    setError('');
    try {
      const updated = await updateRegularUsersPaidModel(!enabled);
      onChange(updated);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update paid model access.');
    } finally {
      setSaving(false);
    }
  }

  async function switchMode(mode: SwarmMode) {
    if (saving || disabled || mode === activeMode) return;
    setSaving(true);
    setError('');
    try {
      const updated = await updateSwarmMode(mode);
      onChange(updated);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update swarm mode.');
    } finally {
      setSaving(false);
    }
  }

  const description = enabled
    ? status.serverKeyConfigured
      ? 'Regular users can run Gemini 4 Neon (Paid) using the studio paid API key or their own personal key.'
      : 'Regular users can connect their own paid Gemini API key to use Gemini 4 Neon (Paid). Configure GEMINI_PAID_API_KEY in Vercel to share a studio key automatically.'
    : 'Turned off for regular users. Only administrators can access Gemini 4 Neon (Paid) and paid key controls.';

  const updatedLabel =
    status.updatedAt && Number.isFinite(Date.parse(status.updatedAt))
      ? `Updated ${new Date(status.updatedAt).toLocaleString()}${status.updatedBy ? ` by ${status.updatedBy}` : ''}`
      : null;

  return (
    <section className="admin-paid-panel" aria-label="Admin paid model API control">
      <div className="admin-paid-copy">
        <div className="admin-paid-eyebrow">
          <ShieldCheck size={15} aria-hidden="true" />
          <span>Admin control</span>
          <span className={`admin-paid-pill ${enabled ? 'is-on' : 'is-off'}`}>
            {enabled ? 'ON for regular users' : 'OFF for regular users'}
          </span>
        </div>
        <h2>Paid model API for regular users</h2>
        <p>{description}</p>
        <div className="admin-swarm-modes" role="group" aria-label="Swarm orchestration mode">
          <span className="admin-swarm-label">Swarm mode:</span>
          {SWARM_MODES.map(mode => (
            <button
              key={mode.id}
              type="button"
              disabled={saving || disabled}
              aria-pressed={activeMode === mode.id}
              title={mode.hint}
              className={`admin-swarm-chip ${activeMode === mode.id ? 'is-active' : ''}`}
              onClick={() => void switchMode(mode.id)}
            >
              {mode.label}
            </button>
          ))}
        </div>
        {updatedLabel && <small className="admin-paid-meta">{updatedLabel}</small>}
        {error && (
          <p role="alert" className="paid-gemini-error">
            {error}
          </p>
        )}
      </div>

      <div className="admin-paid-action">
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="Toggle paid model API access for regular users"
          disabled={saving || disabled}
          className={`admin-switch ${enabled ? 'is-on' : ''}`}
          onClick={() => void toggle()}
        >
          <span className="admin-switch-track" aria-hidden="true">
            <span className="admin-switch-thumb" />
          </span>
          <span className="admin-switch-label">{saving ? 'Saving…' : enabled ? 'ON' : 'OFF'}</span>
        </button>
      </div>
    </section>
  );
}
