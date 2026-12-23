import {
  Copy, KeyRound, 
} from 'lucide-react';
import {
  type AgendaOAuthResultDto,
} from '../api/agenda';
import { useLocale } from '../locale-context';

/** Calendar connection and delivery panels for the agenda page: the Microsoft tenant picker, person filters, the one-time OAuth token and the delivery badge. */

export type MicrosoftTenantChoice = 'common' | 'organizations' | 'consumers' | 'custom';

function isMicrosoftTenantChoice(value: string): value is MicrosoftTenantChoice {
  return value === 'common' || value === 'organizations' || value === 'consumers' || value === 'custom';
}

/** Microsoft tenant picker (#461 remainder): named tenants or a validated custom GUID. */
export function MicrosoftTenantPicker(props: {
  choice: MicrosoftTenantChoice;
  customGuid: string;
  onChoice: (choice: MicrosoftTenantChoice) => void;
  onCustomGuid: (guid: string) => void;
}) {
  const { tr } = useLocale();
  return (
    <>
      <label>
        {tr('مستأجر Microsoft (Tenant)', 'Microsoft tenant')}
        <select
          value={props.choice}
          onChange={event => {
            if (isMicrosoftTenantChoice(event.target.value)) props.onChoice(event.target.value);
          }}
        >
          <option value="common">{tr('عام (حسابات عمل وشخصية)', 'Common (work + personal)')}</option>
          <option value="organizations">{tr('منظمات فقط', 'Organizations only')}</option>
          <option value="consumers">{tr('حسابات شخصية فقط', 'Consumers only')}</option>
          <option value="custom">{tr('مستأجر محدد (GUID)', 'Specific tenant (GUID)')}</option>
        </select>
      </label>
      {props.choice === 'custom' && (
        <label>
          {tr('معرّف المستأجر (GUID)', 'Tenant id (GUID)')}
          <input
            value={props.customGuid}
            dir="ltr"
            placeholder="123e4567-e89b-12d3-a456-426614174000"
            onChange={event => props.onCustomGuid(event.target.value)}
          />
        </label>
      )}
    </>
  );
}

/**
 * Cross-provider person filter (#461 remainder): when on, external events
 * block this provider only when they verifiably involve a listed person.
 * Unverifiable events still block — the hint says so in both locales.
 */
export function PersonFilterFields(props: {
  enabled: boolean;
  personsText: string;
  onEnabled: (enabled: boolean) => void;
  onPersonsText: (text: string) => void;
}) {
  const { tr } = useLocale();
  return (
    <>
      <label className="wa-agenda-check">
        <input type="checkbox" checked={props.enabled}
          onChange={event => props.onEnabled(event.target.checked)} />
        {tr('تصفية الأحداث حسب الشخص (تقويم مشترك)', 'Filter events by person (shared calendar)')}
      </label>
      {props.enabled && (
        <>
          <label>
            {tr('الأشخاص (بريد إلكتروني أو رقم واتساب، واحد في كل سطر)', 'People (email or WhatsApp number, one per line)')}
            <textarea
              value={props.personsText}
              dir="ltr"
              rows={3}
              placeholder={'dr@example.com\n201111222333@s.whatsapp.net'}
              onChange={event => props.onPersonsText(event.target.value)}
            />
          </label>
          <p className="wa-agent-hint">
            {tr('الأحداث التي لا تخص أي شخص مدرج لن تحجب المواعيد. الأحداث التي لا يمكن التحقق من أطرافها تظل حاجبة دائمًا.',
              'Events involving none of the listed people will not block slots. Events whose parties cannot be verified always still block.')}
          </p>
        </>
      )}
    </>
  );
}

/**
 * Refresh token shown exactly once after OAuth acquisition (#461 remainder).
 * The server never stores it; the owner copies it into the named env var.
 */
export function OAuthTokenOncePanel(props: { result: AgendaOAuthResultDto; onDismiss: () => void }) {
  const { tr } = useLocale();
  const { result } = props;
  const assignment = `${result.refreshTokenEnv}=${result.refreshToken}`;
  return (
    <div className="wa-agenda-oauth-result" role="alert">
      <p>
        <KeyRound size={14} />{' '}
        {tr('تم الحصول على رمز تجديد OAuth. يُعرض مرة واحدة فقط — انسخه الآن.',
          'OAuth refresh token acquired. It is shown once only — copy it now.')}
      </p>
      <p>
        {tr('ضعه في متغير البيئة التالي في إعدادات النشر (ملف .env بصلاحيات 0600)، ثم أعد تشغيل الخدمة. لا يُحفظ الرمز على الخادم أبدًا.',
          'Set it in the env var below in your deployment config (.env with 0600 permissions), then restart the service. The token is never stored on the server.')}
      </p>
      <code dir="ltr" className="wa-agenda-oauth-token">{assignment}</code>
      <p>
        {result.health.state === 'ok'
          ? tr('تم التحقق من صلاحية التفويض بنجاح.', 'The grant was verified healthy.')
          : `${tr('التحقق من التفويض لم ينجح بعد', 'Grant verification did not pass yet')}: ${result.health.detail}`}
      </p>
      <span className="wa-agenda-form-actions">
        <button
          type="button"
          className="wa-secondary-button"
          onClick={() => { void navigator.clipboard?.writeText(assignment).catch(() => undefined); }}
        >
          <Copy size={14} /> {tr('نسخ', 'Copy')}
        </button>
        <button type="button" className="wa-primary-button" onClick={props.onDismiss}>
          {tr('حفظته — إخفاء', 'Saved it — hide')}
        </button>
      </span>
    </div>
  );
}

/** Delivery badge for one waitlist offer (#461): held states name their reason. */
export function AgendaDeliveryBadge(props: {
  state: string | null; route: string | null; holdReason: string | null;
}) {
  const { tr } = useLocale();
  if (!props.state) return null;
  if (props.state === 'held') {
    return (
      <output className="wa-agenda-delivery is-held">
        {tr('متوقف مؤقتًا', 'Held')}{props.holdReason ? `: ${props.holdReason}` : ''}
      </output>
    );
  }
  if (props.state === 'sent') {
    return (
      <span className="wa-agenda-delivery is-sent">
        {props.route === 'template'
          ? tr('أُرسل بقالب معتمد', 'Sent via approved template')
          : tr('أُرسل', 'Sent')}
      </span>
    );
  }
  if (props.state === 'failed') {
    return <span className="wa-agenda-delivery is-failed">{tr('فشل الإرسال', 'Delivery failed')}</span>;
  }
  return <span className="wa-agenda-delivery">{tr('قيد الإرسال', 'Sending…')}</span>;
}
