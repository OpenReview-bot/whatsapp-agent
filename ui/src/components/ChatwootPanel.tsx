import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { MessagesSquare, RefreshCw } from 'lucide-react';
import { crmApi, type ChatwootDeliveryDto, type ChatwootStatusDto } from '../api/crm';
import { useLocale } from '../locale-context';

/**
 * #504: Chatwoot bridge operator panel — settings, connection test,
 * mirror health, and the delivery ledger with redrive. The API token
 * and webhook secret are env-only (CHATWOOT_API_TOKEN /
 * CHATWOOT_WEBHOOK_SECRET); this panel shows presence, never values.
 */
export function ChatwootPanel() {
  const { tr } = useLocale();
  const [status, setStatus] = useState<ChatwootStatusDto | null>(null);
  const [deliveries, setDeliveries] = useState<ChatwootDeliveryDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [baseUrl, setBaseUrl] = useState('');
  const [accountId, setAccountId] = useState('0');
  const [inboxId, setInboxId] = useState('0');

  const load = useCallback(() => Promise.all([
    crmApi.chatwootStatus(),
    crmApi.listChatwootDeliveries(),
  ]).then(
    ([statusResult, deliveriesResult]) => {
      setStatus(statusResult.status);
      setDeliveries(deliveriesResult.deliveries);
      setEnabled(statusResult.status.settings.enabled);
      setBaseUrl(statusResult.status.settings.baseUrl);
      setAccountId(String(statusResult.status.settings.accountId));
      setInboxId(String(statusResult.status.settings.inboxId));
      setError('');
      return null;
    },
    () => {
      setError(tr('تعذر تحميل حالة جسر Chatwoot.', 'Could not load the Chatwoot bridge status.'));
      return null;
    },
  ).finally(() => setLoading(false)), [tr]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (action: () => Promise<void>, failure: string) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const save = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const result = await crmApi.saveChatwootSettings({
        enabled,
        baseUrl: baseUrl.trim(),
        accountId: Number(accountId) || 0,
        inboxId: Number(inboxId) || 0,
      });
      setStatus(result.status);
      setNotice(tr('حُفظت إعدادات الجسر.', 'Bridge settings saved.'));
    }, tr('تعذر حفظ الإعدادات. تحقق من الرابط والأرقام.', 'Could not save settings. Check the URL and IDs.'));
  };

  const health = status?.health;
  const webhookUrl = `${typeof window === 'undefined' ? '' : window.location.origin}/api/webhooks/chatwoot`;

  return (
    <section className="crm-integration" aria-label={tr('جسر Chatwoot', 'Chatwoot bridge')}>
      <div className="crm-section-heading">
        <div>
          <h3><MessagesSquare size={18} />{tr('جسر Chatwoot', 'Chatwoot bridge')}</h3>
          <p>{tr('مرآة المحادثات إلى صندوق Chatwoot، وردود الوكلاء تعود إلى واتساب.', 'Mirror conversations into a Chatwoot inbox; agent replies come back to WhatsApp.')}</p>
        </div>
        <button type="button" className="crm-button" disabled={loading || busy} onClick={() => { setLoading(true); void load(); }}>
          <RefreshCw size={16} />{tr('تحديث', 'Refresh')}
        </button>
      </div>

      {error && <div className="crm-feedback crm-error" role="alert">{error}</div>}
      {notice && <output className="crm-feedback">{notice}</output>}
      {loading && !status && <output className="crm-state">{tr('جارٍ تحميل حالة الجسر…', 'Loading bridge status…')}</output>}

      {status && (
        <output className="crm-state">
          {status.enabled ? tr('مفعّل', 'Enabled') : tr('متوقف', 'Disabled')}
          {' · '}{status.configured ? tr('مهيّأ بالكامل', 'Fully configured') : tr('غير مكتمل التهيئة', 'Not fully configured')}
          {' · '}{tr('توكن API', 'API token')}: {status.tokenPresent ? tr('موجود', 'present') : tr('مفقود (CHATWOOT_API_TOKEN)', 'missing (CHATWOOT_API_TOKEN)')}
          {' · '}{tr('سر الويب هوك', 'Webhook secret')}: {status.webhookSecretPresent ? tr('موجود', 'present') : tr('مفقود (CHATWOOT_WEBHOOK_SECRET)', 'missing (CHATWOOT_WEBHOOK_SECRET)')}
          {' · '}{tr('الرد العكسي', 'Reply-back')}: {status.replyBackEnabled ? tr('نشط', 'active') : tr('غير نشط', 'inactive')}
          {status.pausedReason && <> {' · '}{tr('موقوف مؤقتًا', 'Paused')}: <bdi>{status.pausedReason}</bdi></>}
          {health && <> {' · '}{tr(`المرآة: ${health.pending} معلّقة · ${health.failed} فاشلة · ${health.dead} ميتة · ${health.delivered} مُسلّمة · ${health.mappings} محادثة مرتبطة`, `Mirror: ${health.pending} pending · ${health.failed} failed · ${health.dead} dead · ${health.delivered} delivered · ${health.mappings} mapped chats`)}</>}
          {status.lastSyncAt && <> {' · '}{tr('آخر مزامنة', 'Last sync')} <bdi>{new Date(status.lastSyncAt).toLocaleTimeString()}</bdi></>}
          {status.lastError && <> {' · '}{tr('آخر خطأ', 'Last error')}: <bdi>{status.lastError}</bdi></>}
        </output>
      )}

      <form className="crm-form" onSubmit={save}>
        <fieldset disabled={busy || loading}>
          <div className="crm-form-grid">
            <label className="crm-field">
              <span>{tr('رابط Chatwoot', 'Chatwoot base URL')}</span>
              <input type="url" dir="ltr" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://chatwoot.example.com" />
            </label>
            <label className="crm-field">
              <span>{tr('رقم الحساب', 'Account ID')}</span>
              <input type="number" min={0} dir="ltr" value={accountId} onChange={(e) => setAccountId(e.target.value)} />
            </label>
            <label className="crm-field">
              <span>{tr('رقم صندوق الوارد (API)', 'Inbox ID (API channel)')}</span>
              <input type="number" min={0} dir="ltr" value={inboxId} onChange={(e) => setInboxId(e.target.value)} />
            </label>
            <label className="crm-field">
              <span>{tr('تفعيل الجسر', 'Enable bridge')}</span>
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            </label>
          </div>
          <p>
            <small>
              {tr('رابط الويب هوك للرد العكسي (أضفه في Chatwoot مع حدث message_created وسر التوقيع):', 'Reply-back webhook URL (add it in Chatwoot for message_created with its signing secret):')}{' '}
              <code dir="ltr">{webhookUrl}</code>
            </small>
          </p>
          <div className="crm-actions">
            <button type="submit" className="crm-button crm-primary">{tr('حفظ الإعدادات', 'Save settings')}</button>
            <button
              type="button"
              className="crm-button"
              onClick={() => void run(async () => {
                const result = await crmApi.testChatwoot();
                setStatus(result.status);
                if (!result.ok) throw new Error(result.error ?? 'test failed');
                setNotice(tr('نجح اختبار الاتصال.', 'Connection test succeeded.'));
              }, tr('فشل اختبار الاتصال. تحقق من التوكن والرابط والصندوق.', 'Connection test failed. Check the token, URL, and inbox.'))}
            >
              {tr('اختبار الاتصال', 'Test connection')}
            </button>
            <button
              type="button"
              className="crm-button"
              onClick={() => void run(async () => {
                const result = await crmApi.drainChatwoot();
                setStatus(result.status);
                setDeliveries((await crmApi.listChatwootDeliveries()).deliveries);
                setNotice(tr(`اكتملت المزامنة: ${result.summary.delivered} مُسلّمة، ${result.summary.dead} ميتة.`, `Sync finished: ${result.summary.delivered} delivered, ${result.summary.dead} dead.`));
              }, tr('تعذرت المزامنة الآن.', 'Sync could not run now.'))}
            >
              {tr('مزامنة الآن', 'Sync now')}
            </button>
            {health && health.dead > 0 && (
              <button
                type="button"
                className="crm-button"
                onClick={() => void run(async () => {
                  const result = await crmApi.redriveChatwootDead();
                  setStatus(result.status);
                  setDeliveries((await crmApi.listChatwootDeliveries()).deliveries);
                  setNotice(tr(`أُعيدت جدولة ${result.redriven} تسليمًا ميتًا.`, `${result.redriven} dead deliveries redriven.`));
                }, tr('تعذرت إعادة التسليم.', 'Could not redrive dead deliveries.'))}
              >
                {tr('إعادة كل الميت', 'Redrive all dead')}
              </button>
            )}
          </div>
        </fieldset>
      </form>

      {status && (
        <div className="crm-list">
          {deliveries.length === 0 ? (
            <p className="crm-state">{tr('لا توجد تسليمات مرآة بعد.', 'No mirror deliveries yet.')}</p>
          ) : deliveries.map((delivery) => (
            <div className="crm-record" key={delivery.id}>
              <div className="crm-record-text">
                <p><bdi>{delivery.event}</bdi> · <bdi>{delivery.state}</bdi></p>
                <small>
                  {tr(`${delivery.attemptCount} محاولات`, `${delivery.attemptCount} attempts`)}
                  {delivery.nextAttemptAt ? <> · {tr('المحاولة التالية', 'next attempt')} <bdi>{new Date(delivery.nextAttemptAt).toLocaleTimeString()}</bdi></> : null}
                  {delivery.lastError ? <> · <bdi>{delivery.lastError}</bdi></> : null}
                </small>
              </div>
              {(delivery.state === 'dead' || delivery.state === 'failed') && (
                <div className="crm-actions">
                  <button
                    type="button"
                    className="crm-button"
                    disabled={busy}
                    onClick={() => void run(async () => {
                      await crmApi.redriveChatwootDelivery(delivery.id);
                      setDeliveries((await crmApi.listChatwootDeliveries()).deliveries);
                      setNotice(tr('أُعيدت جدولة التسليم.', 'Delivery redriven.'));
                    }, tr('تعذرت إعادة التسليم.', 'Could not redrive delivery.'))}
                  >
                    {tr('إعادة التسليم', 'Redrive')}
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
