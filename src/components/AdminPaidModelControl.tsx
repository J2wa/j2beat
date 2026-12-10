import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { DEFAULT_SWARM_MODE, normalizeSwarmMode, SWARM_MODE_OPTIONS, type SwarmMode } from '../../shared/models';
import { updateSwarmMode, type PaidModelPolicyStatus } from '../services/paidGemini';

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

  const activeMode: SwarmMode = normalizeSwarmMode(status.swarmMode) ?? DEFAULT_SWARM_MODE;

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

  const description = status.serverNeonAvailable
    ? 'Studio paid key active for B1 (Neon Listener) and Gemini 4 Neon. Parallel Hydrogen modes (A1 / A2) require zero Neon spend.'
    : status.serverKeyConfigured
      ? 'Studio Gemini key configured for standard modes (A1 / A2). Users can connect a personal Neon key for B1 or Gemini 4 Neon.'
      : 'Configure GEMINI_PAID_API_KEY in Vercel to share a studio key, or let users connect their own key for B1 / Gemini 4 Neon.';

  const updatedLabel =
    status.updatedAt && Number.isFinite(Date.parse(status.updatedAt))
      ? `Updated ${new Date(status.updatedAt).toLocaleString()}${status.updatedBy ? ` by ${status.updatedBy}` : ''}`
      : null;

  return (
    <section className="admin-paid-panel" aria-label="Admin swarm pipeline control">
      <div className="admin-paid-copy">
        <div className="admin-paid-eyebrow">
          <ShieldCheck size={15} aria-hidden="true" />
          <span>Admin control</span>
          <span className={`admin-paid-pill ${status.serverNeonAvailable ? 'is-on' : 'is-off'}`}>
            {status.serverNeonAvailable ? 'Studio Neon ready' : 'Standard keys'}
          </span>
        </div>
        <h2>Default pipeline &amp; Neon key status</h2>
        <p>{description}</p>
        <div className="admin-swarm-modes" role="group" aria-label="Swarm orchestration mode">
          <span className="admin-swarm-label">Default mode:</span>
          {SWARM_MODE_OPTIONS.map(mode => (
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
    </section>
  );
}
