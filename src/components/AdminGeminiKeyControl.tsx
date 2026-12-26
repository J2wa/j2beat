import { useEffect, useState, type FormEvent } from 'react';
import { KeyRound } from 'lucide-react';
import { isStorageFailure } from '../utils/adaptivePolling';

type KeySettings = {
  activeId: string | null;
  defaultConfigured: boolean;
  keys: { id: string; label: string; neon: boolean }[];
};

type KeyChange = { action: 'select'; activeId: string | null } | { action: 'add'; label: string; apiKey: string };

async function requestSettings(change?: KeyChange, signal?: AbortSignal): Promise<KeySettings> {
  const response = await fetch('/api/status?settings=gemini-keys', {
    signal,
    ...(change && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(change),
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (isStorageFailure(response.status, data)) {
      throw new Error(data.error || 'Gemini key settings storage is temporarily unavailable. Your saved keys have not been changed.');
    }
    throw new Error(data.error || 'Could not load Gemini key settings. Try again.');
  }
  return data;
}

export function AdminGeminiKeyControl({ disabled, onSelectionChange }: {
  disabled: boolean;
  onSelectionChange: () => void;
}) {
  const [settings, setSettings] = useState<KeySettings>();
  const [label, setLabel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    requestSettings(undefined, controller.signal)
      .then(setSettings)
      .catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [loadAttempt]);

  async function save(change: KeyChange) {
    if (saving || disabled) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const updated = await requestSettings(change);
      setSettings(updated);
      if (change.action === 'add') {
        setLabel('');
        setApiKey('');
        setNotice('Gemini key saved. Select it above to start using it.');
      } else {
        onSelectionChange();
        setNotice('Active Gemini key updated for your upcoming requests.');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update your Gemini key settings.');
    } finally {
      setSaving(false);
    }
  }

  function addKey(event: FormEvent) {
    event.preventDefault();
    void save({ action: 'add', label: label.trim(), apiKey: apiKey.trim() });
  }

  return (
    <section className="admin-paid-panel" aria-label="Admin Gemini API keys">
      <div className="admin-paid-copy">
        <div className="admin-paid-eyebrow"><KeyRound size={15} aria-hidden="true" /><span>Admin control</span></div>
        <h2>Gemini API keys</h2>
        <p>Choose the key your account uses for Gemini requests from Music Studio.</p>
        {settings && <>
          <label className="admin-key-field">
            <span>Active API key</span>
            <select
              value={settings.activeId ?? ''}
              disabled={disabled || saving}
              onChange={event => void save({ action: 'select', activeId: event.target.value || null })}
            >
              <option value="">Vercel default</option>
              {settings.keys.map(key => <option key={key.id} value={key.id}>{key.label}{key.neon ? ' (Neon enabled)' : ''}</option>)}
            </select>
          </label>
          {!settings.defaultConfigured && <p>No standard Gemini key is configured in Vercel.</p>}
          <form className="admin-key-form" onSubmit={addKey}>
            <label className="admin-key-field">
              <span>Key name</span>
              <input value={label} onChange={event => setLabel(event.target.value)} maxLength={64} required disabled={disabled || saving} />
            </label>
            <label className="admin-key-field">
              <span>Gemini API key</span>
              <input type="password" autoComplete="off" value={apiKey} onChange={event => setApiKey(event.target.value)} required maxLength={512} disabled={disabled || saving} />
            </label>
            <button className="aces-button" type="submit" disabled={disabled || saving || !label.trim() || !apiKey.trim()}>
              {saving ? 'Saving…' : 'Add API key'}
            </button>
          </form>
        </>}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert" className="paid-gemini-error">{error}</p>}
        {!settings && error && <button type="button" className="aces-button" onClick={() => {
          setError('');
          setLoadAttempt(attempt => attempt + 1);
        }}>Retry</button>}
      </div>
    </section>
  );
}
