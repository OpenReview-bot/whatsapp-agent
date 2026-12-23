import { useState } from 'react';
import {
  type AgendaMessageSettingsDto,
  type AgendaTemplateDto,
  type AgendaConsentAliasDto,
  type AgendaBookingOfferDto,
} from '../api/agenda';
import { useLocale } from '../locale-context';

/** Reminder template, consent alias, booking offer and message settings panels for the agenda page. */

const AGENDA_VARIABLE_OPTIONS = ['name', 'service', 'provider', 'start', 'link', 'minutes_left'] as const;

function TemplateFields(props: {
  label: string;
  value: AgendaTemplateDto | null;
  onChange: (value: AgendaTemplateDto | null) => void;
}) {
  const { tr } = useLocale();
  const value = props.value;
  const [rows, setRows] = useState<Array<{ rowId: string; variable: string }>>(
    () => (value?.variables ?? []).map((variable, index) => ({ rowId: `row-${index}`, variable })));
  const [nextRowId, setNextRowId] = useState(rows.length);
  const setVariables = (next: Array<{ rowId: string; variable: string }>) => {
    setRows(next);
    if (!value) return;
    props.onChange({ ...value, variables: next.map(row => row.variable) });
  };
  return (
    <fieldset className="wa-agenda-template-fields">
      <legend>{props.label}</legend>
      <label className="wa-agenda-check">
        <input
          type="checkbox" checked={value !== null}
          onChange={event => props.onChange(event.target.checked
            ? { name: '', language: 'en_US', variables: [] }
            : null)}
        />
        {tr('استخدام قالب معتمد خارج نافذة ٢٤ ساعة', 'Use an approved template outside the 24-hour window')}
      </label>
      {value && (
        <>
          <label>
            {tr('اسم القالب', 'Template name')}
            <input
              dir="ltr" value={value.name}
              onChange={event => props.onChange({ ...value, name: event.target.value })}
              placeholder="agenda_offer"
            />
          </label>
          <label>
            {tr('لغة القالب', 'Template language')}
            <input
              dir="ltr" value={value.language}
              onChange={event => props.onChange({ ...value, language: event.target.value })}
              placeholder="en_US"
            />
          </label>
          {rows.map((row, index) => (
            <label key={row.rowId}>
              {`{{${index + 1}}}`}
              <select
                value={row.variable}
                onChange={event => setVariables(rows.map(r => (r.rowId === row.rowId ? { ...r, variable: event.target.value } : r)))}
              >
                {AGENDA_VARIABLE_OPTIONS.map(option => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>
              <button
                type="button" className="wa-agenda-mini"
                onClick={() => setVariables(rows.filter(r => r.rowId !== row.rowId))}
              >
                {tr('حذف', 'Remove')}
              </button>
            </label>
          ))}
          <button
            type="button" className="wa-agenda-mini"
            onClick={() => {
              setVariables([...rows, { rowId: `row-${nextRowId}`, variable: 'name' }]);
              setNextRowId(nextRowId + 1);
            }}
          >
            {tr('إضافة متغير', 'Add variable')}
          </button>
        </>
      )}
    </fieldset>
  );
}

/**
 * Consent aliases (#461): public visitors whose form consent bound their
 * phone as a delivery identity. Revoking stops binding at once and
 * supersedes pending offers/reminders to that number.
 */
export function AgendaConsentAliasesPanel(props: {
  aliases: AgendaConsentAliasDto[];
  onRevoke: (jid: string) => void;
}) {
  const { tr } = useLocale();
  return (
    <section className="wa-agenda-panel" aria-label={tr('هويات الموافقة', 'Consent identities')}>
      <h3>{tr('هويات الزوار بموافقتهم', 'Visitor consent identities')}</h3>
      <p className="wa-agent-hint">
        {tr('زوار الصفحة العامة الذين وافقوا صراحةً على استلام رسائل واتساب؛ تُربط أرقامهم كهوية تسليم حتى لو لم يراسلوك من قبل. الإلغاء يوقف التسليم فورًا ويُلغي الرسائل المعلّقة.',
          'Public visitors who explicitly consented to WhatsApp messages; their numbers bind as delivery identities even if they never messaged you. Revoking stops delivery at once and cancels pending messages.')}
      </p>
      {props.aliases.length === 0 && (
        <p className="wa-agent-hint">{tr('لا توجد هويات موافقة بعد.', 'No consent identities yet.')}</p>
      )}
      {props.aliases.map(alias => (
        <div key={alias.jid} className="wa-agenda-row">
          <span dir="ltr">{alias.jid.replace('@s.whatsapp.net', '')}</span>
          <span className="wa-agenda-delivery">
            {alias.state === 'active'
              ? tr('مفعّلة', 'Active')
              : tr('ملغاة', 'Revoked')}
          </span>
          {alias.state === 'active' && (
            <button type="button" className="wa-secondary-button" onClick={() => props.onRevoke(alias.jid)}>
              {tr('إلغاء', 'Revoke')}
            </button>
          )}
        </div>
      ))}
    </section>
  );
}

/**
 * Booking offers (#461 moderator booking lane): the verified slot offers
 * the moderator sent in chat and how each settled — held, confirmed, or
 * lapsed. Read-only audit; offers are created by the lane or the owner API.
 */
export function AgendaBookingOffersPanel(props: { offers: AgendaBookingOfferDto[] }) {
  const { tr, language } = useLocale();
  const stateLabel = (state: AgendaBookingOfferDto['state']): string => {
    switch (state) {
      case 'offered': return tr('بانتظار الاختيار', 'Awaiting pick');
      case 'held': return tr('محجوز مؤقتًا', 'Held');
      case 'confirmed': return tr('تم الحجز', 'Booked');
      case 'lapsed': return tr('انتهى', 'Lapsed');
      case 'superseded': return tr('استُبدل', 'Superseded');
      case 'cancelled': return tr('أُلغي', 'Cancelled');
      default: return state;
    }
  };
  const startLabel = (offer: AgendaBookingOfferDto): string => {
    const startMs = offer.claimedStartMs ?? offer.slots[0]?.startMs;
    if (startMs === undefined) return '';
    return new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-GB', {
      weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(startMs));
  };
  return (
    <section className="wa-agenda-panel" aria-label={tr('عروض الحجز', 'Booking offers')}>
      <h3>{tr('عروض الحجز داخل المحادثة', 'In-chat booking offers')}</h3>
      <p className="wa-agent-hint">
        {tr('عندما يطلب عميل حجزًا يعرض المساعد مواعيد متحققًا منها كاختيارات قابلة للضغط؛ الضغطة تحجز الموعد مؤقتًا ثم تؤكده. لا تُعرض أبدًا مواعيد غير متحقق منها.',
          'When a customer asks to book, the assistant offers verified times as tappable choices; a tap holds the slot and a confirm tap books it. Unverified times are never offered.')}
      </p>
      {props.offers.length === 0 && (
        <p className="wa-agent-hint">{tr('لا توجد عروض حجز بعد.', 'No booking offers yet.')}</p>
      )}
      {props.offers.slice(0, 20).map(offer => (
        <div key={offer.id} className="wa-agenda-row">
          <span dir="ltr">{offer.chatId.replace('@s.whatsapp.net', '')}</span>
          <span>{offer.serviceId} · {startLabel(offer)}</span>
          <span className="wa-agenda-delivery">{stateLabel(offer.state)}</span>
        </div>
      ))}
    </section>
  );
}

/**
 * Message settings (#461): the approved Meta template for out-of-window
 * waitlist offers. Booking reminder templates live in the reminder
 * channel settings above. Saving is registry-validated
 * server-side; refusals surface verbatim so the owner can fix the template.
 */
export function AgendaMessageSettingsPanel(props: {
  settings: AgendaMessageSettingsDto;
  onSave: (settings: AgendaMessageSettingsDto) => void;
}) {
  const { tr } = useLocale();
  const [draft, setDraft] = useState<AgendaMessageSettingsDto>(props.settings);
  return (
    <section className="wa-agenda-panel" aria-label={tr('رسائل المواعيد', 'Appointment messages')}>
      <h3>{tr('رسائل عروض قائمة الانتظار', 'Waitlist offer messages')}</h3>
      <p className="wa-agent-hint">
        {tr('خارج نافذة خدمة العملاء (٢٤ ساعة) لا يقبل واتساب الرسائل الحرة؛ تُرسل عروض قائمة الانتظار بقالب معتمد، وإن تعذّر ذلك يتوقف العرض مع إظهار السبب بدل أن يضيع بصمت.',
          'Outside the 24-hour customer-service window WhatsApp refuses free-form messages; waitlist offers ride an approved template, and when that is impossible the offer holds with its reason shown instead of dropping silently.')}
      </p>
      <form
        className="wa-agenda-form"
        onSubmit={event => {
          event.preventDefault();
          props.onSave(draft);
        }}
      >
        <TemplateFields
          label={tr('قالب عروض قائمة الانتظار', 'Waitlist offer template')}
          value={draft.offerTemplate}
          onChange={offerTemplate => setDraft({ ...draft, offerTemplate })}
        />
        <button type="submit" className="wa-primary-button">{tr('حفظ إعدادات الرسائل', 'Save message settings')}</button>
      </form>
    </section>
  );
}
