import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { availableStudioModes, normalizeStudioMode, SWARM_MODE_OPTIONS, type StudioMode } from '../../shared/models';
import { updateStudioModeAvailability, updateSwarmMode, type PaidModelPolicyStatus } from '../services/paidGemini';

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

  const disabledModes = status.disabledModes ?? [];
  const availableModes = availableStudioModes(disabledModes, status.serverKeyConfigured);
  const activeMode = availableModes.find(mode => mode.id === normalizeStudioMode(status.swarmMode)) ?? availableModes[0];

  async function save(change: () => Promise<PaidModelPolicyStatus>) {
    if (saving || disabled) return;
    setSaving(true);
    setError('');
    try {
      onChange(await change());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update Studio mode settings.');
    } finally {
      setSaving(false);
    }
  }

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
        </div>
        <h2>Studio analysis modes</h2>
        <p>Mode availability applies to everyone in Music Studio.</p>
        <div className="admin-swarm-modes" role="group" aria-label="Mode availability">
          {SWARM_MODE_OPTIONS.map(mode => {
            const enabled = !disabledModes.includes(mode.id);
            return (
              <button
                key={mode.id}
                type="button"
                role="switch"
                aria-checked={enabled}
                aria-label={mode.label}
                disabled={saving || disabled}
                className={`admin-switch ${enabled ? 'is-on' : ''}`}
                onClick={() => void save(() => updateStudioModeAvailability({ id: mode.id, enabled: !enabled }))}
              >
                <span className="admin-switch-track" aria-hidden="true"><span className="admin-switch-thumb" /></span>
                <span>{mode.label}</span>
              </button>
            );
          })}
        </div>
        <div className="admin-swarm-modes" role="group" aria-label="Swarm orchestration mode">
          <span className="admin-swarm-label">Default mode:</span>
          {SWARM_MODE_OPTIONS.map(mode => (
            <button
              key={mode.id}
              type="button"
              disabled={saving || disabled || !availableModes.some(option => option.id === mode.id)}
              aria-pressed={activeMode?.id === mode.id}
              title={mode.hint}
              className={`admin-swarm-chip ${activeMode?.id === mode.id ? 'is-active' : ''}`}
              onClick={() => { if (status.swarmMode !== mode.id) void save(() => updateSwarmMode(mode.id)); }}
            >
              {mode.label}
            </button>
          ))}
        </div>
        {!status.serverKeyConfigured && <p>Mode 3 requires a studio Gemini key with Neon access in Vercel.</p>}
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
