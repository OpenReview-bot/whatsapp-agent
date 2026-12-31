import { useCallback, useEffect, useState } from 'react';
import { metaEmbeddedSignupApi, type EmbeddedSignupStatusView } from '../api/meta-embedded-signup';
import { useLocale } from '../locale-context';
import { loadFacebookSdk, runEmbeddedSignup } from '../meta-embedded-signup-sdk';

/**
 * #901 part 4: connect a Meta Cloud number from the cockpit. Hidden while Embedded Signup is off,
 * a list of missing settings while it is half set up, and Meta's own popup once it is ready. The
 * server runs the code exchange and keeps the token sealed; the page only ever sees the IDs.
 */
export interface EmbeddedSignupViewProps {
  status: EmbeddedSignupStatusView;
  busy: boolean;
  message?: string;
  onConnect: () => void;
  onRegister: (pin: string) => void;
}

export function EmbeddedSignupView({ status, busy, message, onConnect, onRegister }: EmbeddedSignupViewProps) {
  const { tr } = useLocale();
  const [pin, setPin] = useState('');
  if (status.state === 'off') return null;
  const connection = status.connection;
  return (
    <section className="wa-ps-section" aria-labelledby="wa-meta-signup">
      <h3 id="wa-meta-signup">{tr('ربط رقم Meta Cloud', 'Connect a Meta Cloud number')}</h3>
      {status.state === 'incomplete' ? (
        <p className="text-sm">{tr('الإعدادات دي لسه ناقصة في البيئة:', 'These settings are still missing from the environment:')} <code dir="ltr">{(status.missing ?? []).join(', ')}</code></p>
      ) : (
        <>
          {connection ? (
            <p className="text-sm">
              {tr('الرقم المربوط:', 'Connected number:')} <strong dir="ltr">{connection.displayPhoneNumber ?? connection.phoneNumberId}</strong>
              {connection.coexistence ? tr(' (لسه شغال على تطبيق WhatsApp Business)', ' (still on the WhatsApp Business app)') : ''}
            </p>
          ) : null}
          {connection?.registration === 'needs_pin' ? (
            <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); onRegister(pin); }}>
              <label className="wa-ps-field"><span>{tr('رمز التحقق بخطوتين (6 أرقام)', 'Two-step verification PIN (6 digits)')}</span>
                <input dir="ltr" inputMode="numeric" autoComplete="off" pattern="\d{6}" maxLength={6} value={pin} onChange={(event) => setPin(event.target.value.replace(/\D/g, ''))} />
              </label>
              <button type="submit" disabled={busy || pin.length !== 6}>{tr('سجّل الرقم', 'Register the number')}</button>
            </form>
          ) : null}
          <button type="button" disabled={busy} onClick={onConnect}>
            {connection ? tr('اربط رقم تاني بـ Meta', 'Connect another number with Meta') : tr('اربط رقم بـ Meta', 'Connect a number with Meta')}
          </button>
          <small>{tr('هيفتح شباك Meta. لما تخلّص، الرقم بيتحفظ هنا والتوكن بيفضل متشفّر على السيرفر.', 'This opens Meta\'s window. When you finish, the number is saved here and its token stays encrypted on the server.')}</small>
        </>
      )}
      {message ? <output className="block text-sm">{message}</output> : null}
    </section>
  );
}

export function MetaEmbeddedSignupPanel() {
  const { tr } = useLocale();
  const [status, setStatus] = useState<EmbeddedSignupStatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | undefined>();

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const next = await metaEmbeddedSignupApi.status(controller.signal);
        if (!controller.signal.aborted) setStatus(next);
      } catch {
        // Older servers and non-owner sessions have no such route; the panel stays hidden.
      }
    })();
    return () => controller.abort();
  }, []);

  const failed = useCallback((error: unknown) => {
    setMessage(error instanceof Error ? error.message : tr('حصلت مشكلة.', 'Something went wrong.'));
  }, [tr]);

  const connect = useCallback(async () => {
    if (status?.state !== 'ready' || !status.appId || !status.configId) return;
    setBusy(true);
    setMessage(undefined);
    try {
      const sdk = await loadFacebookSdk(status.appId, status.graphVersion ?? 'v21.0');
      const result = await runEmbeddedSignup(sdk, status.configId);
      if (!result.ok) {
        setMessage(result.reason === 'cancelled' ? tr('الربط اتلغى.', 'Connecting was cancelled.') : result.message ?? tr('Meta رجعت خطأ.', 'Meta reported an error.'));
        return;
      }
      const connection = await metaEmbeddedSignupApi.complete(result);
      setStatus({ ...status, connection });
      setMessage(connection?.registration === 'needs_pin'
        ? tr('الرقم اتربط. اكتب رمز التحقق بخطوتين عشان يتسجل.', 'The number is connected. Enter its two-step verification PIN to register it.')
        : tr('الرقم اتربط.', 'The number is connected.'));
    } catch (error) {
      failed(error);
    } finally {
      setBusy(false);
    }
  }, [failed, status, tr]);

  const register = useCallback(async (pin: string) => {
    if (!status) return;
    setBusy(true);
    setMessage(undefined);
    try {
      const connection = await metaEmbeddedSignupApi.register(pin);
      setStatus({ ...status, connection });
      setMessage(tr('الرقم اتسجل.', 'The number is registered.'));
    } catch (error) {
      failed(error);
    } finally {
      setBusy(false);
    }
  }, [failed, status, tr]);

  if (!status) return null;
  return <EmbeddedSignupView status={status} busy={busy} message={message} onConnect={() => { void connect(); }} onRegister={(pin) => { void register(pin); }} />;
}
