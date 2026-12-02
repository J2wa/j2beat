import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Lock } from 'lucide-react';
import { checkPaidGeminiKey, setPaidGeminiKey } from '../services/paidGemini';
import { Button } from './BrandSystem';

type Access = { neon: boolean } | null;

export function PaidGeminiSettings({
  access,
  onAccessChange,
  disabled,
  allowed = true,
  serverNeonAvailable = false,
}: {
  access: Access;
  onAccessChange: (access: Access) => void;
  disabled: boolean;
  allowed?: boolean;
  serverNeonAvailable?: boolean;
}) {
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController>(null);
  const analysisBusy = useRef(disabled);
  analysisBusy.current = disabled;
  useEffect(() => () => pending.current?.abort(), []);

  useEffect(() => {
    if (!allowed) {
      pending.current?.abort();
      setError('');
    }
  }, [allowed]);

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = input.current?.value.trim();
    if (!allowed || !key || disabled || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setChecking(true);
    setError('');
    try {
      const result = await checkPaidGeminiKey(key, AbortSignal.any([request.signal, AbortSignal.timeout(15000)]));
      if (request.signal.aborted) return;
      if (!result.neon) throw new Error('Google does not list Gemini 4 Neon for this key. Use a key from a project with Neon access.');
      if (analysisBusy.current) throw new Error('Wait for the current analysis to finish, then connect your key.');
      setPaidGeminiKey(key);
      onAccessChange(result);
    } catch (cause) {
      if (!request.signal.aborted) {
        setError(cause instanceof Error && cause.name !== 'TimeoutError' ? cause.message : 'Could not check the Gemini key. Try again.');
      }
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setChecking(false);
    }
  }

  if (!allowed) {
    return (
      <div className="paid-gemini paid-gemini--disabled" role="status">
        <span className="paid-gemini-disabled-title">
          <Lock size={14} aria-hidden="true" />
          Paid model API (Gemini 4 Neon) · Disabled by administrator
        </span>
        <p>Standard models remain available in Analysis settings. Contact an administrator to turn on paid model access.</p>
      </div>
    );
  }

  const summaryStatus = access
    ? ' · Personal Neon key connected'
    : serverNeonAvailable
      ? ' · Neon enabled via studio key'
      : ' · Neon only';

  return (
    <details className="paid-gemini">
      <summary>Paid Gemini API key{summaryStatus}</summary>
      {access ? (
        <div className="paid-gemini-content">
          <p role="status">Gemini 4 Neon is available in the model selector using your personal key.</p>
          <Button
            disabled={disabled}
            onClick={() => {
              setPaidGeminiKey();
              onAccessChange(null);
            }}
          >
            Disconnect key
          </Button>
        </div>
      ) : (
        <form className="paid-gemini-content" onSubmit={connect}>
          {serverNeonAvailable && (
            <p role="status" className="paid-gemini-studio-active">
              Gemini 4 Neon (Paid) is ready in the model selector using the studio paid API key. You can optionally connect a personal key below to override it for this tab.
            </p>
          )}
          <label htmlFor="paid-gemini-key">{serverNeonAvailable ? 'Personal Gemini API key (optional)' : 'Gemini API key'}</label>
          <div className="paid-gemini-controls">
            <input
              ref={input}
              id="paid-gemini-key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              maxLength={512}
              required
              disabled={disabled || checking}
            />
            <Button type="submit" disabled={disabled || checking}>
              {checking ? 'Checking…' : 'Connect key'}
            </Button>
          </div>
          <p>
            Use a key from a billing-enabled Google AI Studio project. Only Gemini 4 Neon uses this key and its billing. The key clears when you refresh or sign out.
          </p>
          {error && (
            <p role="alert" className="paid-gemini-error">
              {error}
            </p>
          )}
        </form>
      )}
    </details>
  );
}
