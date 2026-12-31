import { useEffect, useState, type FormEvent } from 'react';
import { KeyRound } from 'lucide-react';
import { CLIENT_TOKEN_SCOPES, clientTokensApi, tokenState, type ClientToken, type ClientTokenScope } from '../api/client-tokens';
import { useLocale } from '../locale-context';

const DAY_MS = 86_400_000;
const EXPIRY_DAYS = [0, 30, 90, 365] as const;

type Translate = (ar: string, en: string) => string;

const SCOPE_LABELS: Readonly<Record<ClientTokenScope, readonly [string, string]>> = {
  read: ['قراية المحادثات', 'Read chats'],
  drafts: ['قبول أو رفض المسودات', 'Approve or reject drafts'],
  send: ['إرسال رسايل', 'Send messages'],
  settings: ['تغيير الإعدادات', 'Change settings'],
  admin: ['كل حاجة تانية', 'Everything else'],
};

function scopeLabel(scope: ClientTokenScope, tr: Translate): string {
  const [ar, en] = SCOPE_LABELS[scope];
  return tr(ar, en);
}

/**
 * #1112: tokens for a second phone, a CLI on another machine or an integration, each limited to
 * what it needs. A new token's secret shows once, here, and the owner token is never managed here.
 */
export function ClientTokensPanel({ initialTokens, now: fixedNow }: { initialTokens?: ClientToken[]; now?: number }) {
  const { tr } = useLocale();
  const [now] = useState(() => fixedNow ?? Date.now());
  const [tokens, setTokens] = useState<ClientToken[]>(initialTokens ?? []);
  const [label, setLabel] = useState('');
  const [scopes, setScopes] = useState<ClientTokenScope[]>(['read']);
  const [days, setDays] = useState<(typeof EXPIRY_DAYS)[number]>(90);
  const [secret, setSecret] = useState('');
  const [confirming, setConfirming] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (initialTokens) return undefined;
    const controller = new AbortController();
    const load = async () => {
      try {
        const list = await clientTokensApi.list(controller.signal);
        if (!controller.signal.aborted) setTokens(list);
      } catch (error) {
        if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : String(error));
      }
    };
    void load();
    return () => controller.abort();
  }, [initialTokens]);

  const toggle = (scope: ClientTokenScope) => setScopes((current) =>
    current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope]);

  const create = (event: FormEvent) => {
    event.preventDefault();
    if (!label.trim() || scopes.length === 0) return;
    setBusy(true);
    setMessage('');
    void (async () => {
      try {
        const result = await clientTokensApi.create({ label: label.trim(), scopes, expiresAt: days === 0 ? null : Date.now() + days * DAY_MS });
        setTokens((current) => [result.token, ...current]);
        setSecret(result.secret);
        setLabel('');
      } catch (error) {
        setMessage(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    })();
  };

  const revoke = (id: string) => {
    if (confirming !== id) { setConfirming(id); return; }
    setBusy(true);
    setMessage('');
    void (async () => {
      try {
        const token = await clientTokensApi.revoke(id);
        setTokens((current) => current.map((item) => (item.id === id ? token : item)));
      } catch (error) {
        setMessage(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
        setConfirming('');
      }
    })();
  };

  return (
    <section className="wa-ps-card" aria-label={tr('توكنات لأجهزة وبرامج تانية', 'Tokens for other devices and apps')}>
      <div className="wa-ps-card-head">
        <div>
          <h2 className="flex items-center gap-2"><KeyRound size={18} />{tr('توكنات لأجهزة وبرامج تانية', 'Tokens for other devices and apps')}</h2>
          <p>{tr('اعمل توكن لموبايل تاني أو برنامج أو ربط، وخليه يعمل اللي محتاجه بس. التوكن بيشتغل على HTTPS أو من نفس الجهاز، وتقدر تلغيه في أي وقت.',
            'Make a token for a second phone, a script or an integration, limited to what it needs. It works over HTTPS or from this machine, and you can revoke it any time.')}</p>
        </div>
      </div>
      {secret && <output className="wa-ps-status">
        <span className="block">{tr('انسخ التوكن ده دلوقتي. مش هيظهر تاني، ولو ضاع اعمل واحد جديد.', 'Copy this token now. It will not be shown again; if it is lost, make a new one.')}</span>
        <code className="break-all select-all">{secret}</code>{' '}
        <button type="button" className="wa-ps-button" onClick={() => setSecret('')}>{tr('خلاص نسخته', 'I copied it')}</button>
      </output>}
      <form className="wa-ps-form" onSubmit={create}>
        <label>{tr('اسمه', 'Name')}
          <input type="text" maxLength={80} value={label} onChange={(event) => setLabel(event.target.value)} disabled={busy}
            placeholder={tr('مثلا: موبايل المبيعات', 'For example: sales phone')} />
        </label>
        <fieldset>
          <legend>{tr('يقدر يعمل إيه', 'What it may do')}</legend>
          {CLIENT_TOKEN_SCOPES.map((scope) => <label key={scope}>
            <input type="checkbox" checked={scopes.includes(scope)} onChange={() => toggle(scope)} disabled={busy} /> {scopeLabel(scope, tr)}
          </label>)}
        </fieldset>
        <label>{tr('ينتهي بعد', 'Expires after')}
          <select value={days} onChange={(event) => setDays(EXPIRY_DAYS.find((value) => String(value) === event.target.value) ?? 90)} disabled={busy}>
            {EXPIRY_DAYS.map((value) => <option key={value} value={value}>{value === 0 ? tr('مابينتهيش', 'Never') : tr(`${value} يوم`, `${value} days`)}</option>)}
          </select>
        </label>
        <button type="submit" className="wa-ps-button" disabled={busy || !label.trim() || scopes.length === 0}>{tr('اعمل توكن', 'Make token')}</button>
      </form>
      {message && <output className="wa-ps-status">{message}</output>}
      {tokens.length > 0 && <ul>
        {tokens.map((token) => {
          const state = tokenState(token, now);
          return <li key={token.id}>
            <strong>{token.label}</strong>{' '}<code>{token.prefix}…</code>{' '}
            <span>{token.scopes.map((scope) => scopeLabel(scope, tr)).join(tr('، ', ', '))}</span>{' '}
            <span>{state === 'revoked' ? tr('اتلغى', 'Revoked') : state === 'expired' ? tr('انتهى', 'Expired')
              : token.lastUsedAt === null ? tr('لسه ما اتستخدمش', 'Not used yet') : tr(`آخر استخدام ${new Date(token.lastUsedAt).toLocaleString()}`, `Last used ${new Date(token.lastUsedAt).toLocaleString()}`)}</span>{' '}
            {state === 'live' && <button type="button" className="wa-ps-button wa-ps-button-danger" disabled={busy} onClick={() => revoke(token.id)}>
              {confirming === token.id ? tr('أكد الإلغاء', 'Confirm revoke') : tr('الغيه', 'Revoke')}
            </button>}
          </li>;
        })}
      </ul>}
    </section>
  );
}
