import type { Dispatch, SetStateAction } from 'react';
import {
  KeyRound, RefreshCw,
} from 'lucide-react';
import {
  agendaApi,
  personFilterPersonsFromText,
  type AgendaBindingDto,
  type AgendaBindingHealthDto,
  type AgendaScheduleDto,
  type AgendaStatusDto,
} from '../api/agenda';
import { useLocale } from '../locale-context';
import {
  type MicrosoftTenantChoice,
  MicrosoftTenantPicker,
  PersonFilterFields,
} from './AgendaIntegrationPanels';

export interface AgendaBindingForm {
  kind: 'google' | 'microsoft'; calendarId: string; tokenEnv: string; writeEnabled: boolean;
  meetingEnabled: boolean; refreshTokenEnv: string; clientIdEnv: string; clientSecretEnv: string;
  tenantChoice: MicrosoftTenantChoice; tenantGuid: string;
  personFilterEnabled: boolean; personFilterPersons: string;
}

export interface AgendaCalendarBindingPanelProps {
  schedule: AgendaScheduleDto;
  status: AgendaStatusDto | null;
  binding: AgendaBindingDto | undefined;
  bindingForm: AgendaBindingForm;
  setBindingForm: Dispatch<SetStateAction<AgendaBindingForm>>;
  bindingHealth: AgendaBindingHealthDto[];
  setError: Dispatch<SetStateAction<string>>;
  describeError: (err: unknown) => string;
  connectOAuth: (providerId: string) => Promise<void>;
  recheckHealth: () => Promise<void>;
  refresh: () => Promise<void>;
}

/** The external calendar binding section: connect Google or Microsoft, OAuth, health and person filters. */
export function AgendaCalendarBindingPanel({ schedule, status, binding, bindingForm, setBindingForm, bindingHealth, setError, describeError, connectOAuth, recheckHealth, refresh }: AgendaCalendarBindingPanelProps) {
  const { tr } = useLocale();
  return (
    <section className="wa-agenda-panel" aria-label={tr('ربط التقويم الخارجي', 'External calendar binding')}>
      <h3>{tr('التقويم الخارجي', 'External calendar')}</h3>
      {binding ? (
        <p className="wa-agent-hint">
          {binding.kind} · {binding.calendarId || tr('التقويم الافتراضي', 'default calendar')} ·{' '}
          {tr('متغير الرمز', 'token variable')} <code dir="ltr">{binding.tokenEnv}</code>
          {binding.meetingEnabled && ` · ${tr('روابط اجتماع مفعّلة', 'meeting links on')}`}
          {binding.refreshTokenEnv && ` · ${tr('تجديد OAuth مفعّل', 'OAuth refresh on')}`}
          {binding.kind === 'microsoft' && binding.microsoftTenant &&
            ` · ${tr('المستأجر', 'tenant')} ${binding.microsoftTenant}`}
          {binding.personFilter?.enabled &&
            ` · ${tr('تصفية حسب الشخص', 'person filter')} (${binding.personFilter.persons.join(', ')})`}
          {schedule.personFilter &&
            ` · ${tr('تجاوز الخدمة', 'service override')}: ${schedule.personFilter.enabled
              ? schedule.personFilter.persons.join(', ') : tr('مغلقة', 'off')}`}
          {status && status.counts.syncPending > 0 &&
            ` · ${status.counts.syncPending} ${tr('مزامنة معلّقة', 'sync writes pending')}`}
          {(() => {
            const health = bindingHealth.find(h => h.providerId === binding.providerId);
            if (!health) return null;
            return health.state === 'ok'
              ? ` · ${tr('بيانات الاعتماد سليمة', 'credentials healthy')}`
              : ` · ${tr('مشكلة في بيانات الاعتماد', 'credential problem')}: ${health.detail}`;
          })()}
        </p>
      ) : (
        <p className="wa-agent-hint">
          {tr('غير مرتبط — الحجوزات محلية فقط ولا تتحقق من تقويم خارجي.',
            'Not bound — bookings are local-only and never check an external calendar.')}
        </p>
      )}
      <form
        className="wa-agenda-form"
        onSubmit={event => {
          event.preventDefault();
          const oauth = bindingForm.refreshTokenEnv.trim() || bindingForm.clientIdEnv.trim() ||
            bindingForm.clientSecretEnv.trim()
            ? {
              refreshTokenEnv: bindingForm.refreshTokenEnv.trim() || null,
              clientIdEnv: bindingForm.clientIdEnv.trim() || null,
              clientSecretEnv: bindingForm.clientSecretEnv.trim() || null,
            }
            : { refreshTokenEnv: null, clientIdEnv: null, clientSecretEnv: null };
          void agendaApi.saveBinding({
            providerId: schedule.providerId,
            kind: bindingForm.kind, calendarId: bindingForm.calendarId,
            tokenEnv: bindingForm.tokenEnv, writeEnabled: bindingForm.writeEnabled,
            meetingEnabled: bindingForm.meetingEnabled, ...oauth,
            microsoftTenant: bindingForm.kind === 'microsoft'
              ? (bindingForm.tenantChoice === 'custom'
                ? bindingForm.tenantGuid.trim() : bindingForm.tenantChoice)
              : null,
            personFilter: {
              enabled: bindingForm.personFilterEnabled,
              persons: personFilterPersonsFromText(bindingForm.personFilterPersons),
            },
          }).then(() => refresh()).catch(err => setError(describeError(err)));
        }}
      >
        <label>
          {tr('المزود', 'Provider')}
          <select value={bindingForm.kind} onChange={event =>
            setBindingForm({ ...bindingForm, kind: event.target.value === 'microsoft' ? 'microsoft' : 'google' })}>
            <option value="google">Google</option>
            <option value="microsoft">Microsoft</option>
          </select>
        </label>
        <label>
          {tr('معرّف التقويم (Google)', 'Calendar id (Google)')}
          <input value={bindingForm.calendarId} dir="ltr"
            onChange={event => setBindingForm({ ...bindingForm, calendarId: event.target.value })} />
        </label>
        {bindingForm.kind === 'microsoft' && (
          <MicrosoftTenantPicker
            choice={bindingForm.tenantChoice}
            customGuid={bindingForm.tenantGuid}
            onChoice={choice => setBindingForm({ ...bindingForm, tenantChoice: choice })}
            onCustomGuid={guid => setBindingForm({ ...bindingForm, tenantGuid: guid })}
          />
        )}
        <label>
          {tr('اسم متغير البيئة للرمز', 'Token env-var name')}
          <input value={bindingForm.tokenEnv} dir="ltr" placeholder="WA_CALENDAR_TOKEN"
            onChange={event => setBindingForm({ ...bindingForm, tokenEnv: event.target.value })} />
        </label>
        <label className="wa-agenda-check">
          <input type="checkbox" checked={bindingForm.writeEnabled}
            onChange={event => setBindingForm({ ...bindingForm, writeEnabled: event.target.checked })} />
          {tr('كتابة الحجوزات المؤكدة في التقويم', 'Write confirmed bookings to the calendar')}
        </label>
        <label className="wa-agenda-check">
          <input type="checkbox" checked={bindingForm.meetingEnabled}
            onChange={event => setBindingForm({ ...bindingForm, meetingEnabled: event.target.checked })} />
          {tr('إنشاء رابط Meet/Teams للحجوزات المؤكدة', 'Create a Meet/Teams link for confirmed bookings')}
        </label>
        <PersonFilterFields
          enabled={bindingForm.personFilterEnabled}
          personsText={bindingForm.personFilterPersons}
          onEnabled={enabled => setBindingForm({ ...bindingForm, personFilterEnabled: enabled })}
          onPersonsText={text => setBindingForm({ ...bindingForm, personFilterPersons: text })}
        />
        <label>
          {tr('اسم متغير رمز التجديد (OAuth، اختياري)', 'Refresh-token env-var name (OAuth, optional)')}
          <input value={bindingForm.refreshTokenEnv} dir="ltr" placeholder="WA_CALENDAR_REFRESH"
            onChange={event => setBindingForm({ ...bindingForm, refreshTokenEnv: event.target.value })} />
        </label>
        <label>
          {tr('اسم متغير معرّف العميل (OAuth)', 'Client-id env-var name (OAuth)')}
          <input value={bindingForm.clientIdEnv} dir="ltr" placeholder="WA_CALENDAR_CLIENT_ID"
            onChange={event => setBindingForm({ ...bindingForm, clientIdEnv: event.target.value })} />
        </label>
        <label>
          {tr('اسم متغير سر العميل (OAuth)', 'Client-secret env-var name (OAuth)')}
          <input value={bindingForm.clientSecretEnv} dir="ltr" placeholder="WA_CALENDAR_CLIENT_SECRET"
            onChange={event => setBindingForm({ ...bindingForm, clientSecretEnv: event.target.value })} />
        </label>
        <span className="wa-agenda-form-actions">
          <button type="submit" className="wa-primary-button">{tr('حفظ الربط', 'Save binding')}</button>
          {binding && (
            <button type="button" className="wa-secondary-button" onClick={() =>
              void agendaApi.removeBinding(schedule.providerId)
                .then(() => refresh()).catch(err => setError(describeError(err)))}>
              {tr('فصل التقويم', 'Unbind')}
            </button>
          )}
        </span>
        {binding?.refreshTokenEnv && (
          <span className="wa-agenda-form-actions">
            <button type="button" className="wa-secondary-button"
              onClick={() => void connectOAuth(schedule.providerId)}>
              <KeyRound size={14} />{' '}
              {tr('الاتصال عبر OAuth للحصول على رمز التجديد', 'Connect via OAuth to get a refresh token')}
            </button>
            <button type="button" className="wa-secondary-button" onClick={() => void recheckHealth()}>
              <RefreshCw size={14} /> {tr('إعادة فحص بيانات الاعتماد', 'Re-check credentials')}
            </button>
          </span>
        )}
      </form>
    </section>
  );
}
