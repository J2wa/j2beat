import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { updateRegularUsersPaidModel, type PaidModelPolicyStatus } from '../services/paidGemini';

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
