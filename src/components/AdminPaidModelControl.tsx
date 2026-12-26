import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { STUDIO_MODE } from '../../shared/studioMode';
import { updateStudioModeAvailability, type PaidModelPolicyStatus } from '../services/paidGemini';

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

  const enabled = !status.disabledModes?.includes(STUDIO_MODE.id);

  async function toggle() {
    if (saving || disabled) return;
    setSaving(true);
    setError('');
    try {
      onChange(await updateStudioModeAvailability({ id: STUDIO_MODE.id, enabled: !enabled }));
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
        <h2>Studio analysis</h2>
        <p>Turning off B1 pauses analysis for everyone in Music Studio.</p>
        <div className="admin-swarm-modes">
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            disabled={saving || disabled}
            className={`admin-switch ${enabled ? 'is-on' : ''}`}
            onClick={() => void toggle()}
          >
            <span className="admin-switch-track" aria-hidden="true"><span className="admin-switch-thumb" /></span>
            <span>{STUDIO_MODE.label}</span>
          </button>
        </div>
        {!status.serverNeonAvailable && <p>B1 requires a Gemini key with Neon access.</p>}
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
