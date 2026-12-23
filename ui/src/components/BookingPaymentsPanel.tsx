import { useState } from 'react';
import type {
  AgendaPaymentConfigDto, AgendaPaymentDto, AgendaPaymentStatusDto, AgendaServicePaymentDto,
} from '../api/agenda';
import { useLocale } from '../locale-context';

/** Booking payments (#461 remainder): payment settings, per-service terms and the payments list with owner actions. Split out of AgendaPage.tsx for #270. */

function paymentStateLabel(state: string): [string, string] {
  switch (state) {
    case 'pending': return ['بانتظار الدفع', 'Payment pending'];
    case 'paid': return ['مدفوع', 'Paid'];
    case 'paid_manual': return ['مدفوع يدويًا', 'Paid manually'];
    case 'failed': return ['فشل الدفع', 'Payment failed'];
    case 'expired': return ['انتهى', 'Expired'];
    case 'voided': return ['ملغي', 'Voided'];
    case 'refund_pending': return ['استرداد معلّق', 'Refund pending'];
    case 'refunded': return ['مُسترد', 'Refunded'];
    case 'deposit_paid': return ['العربون مدفوع', 'Deposit paid'];
    case 'balance_pending': return ['بانتظار الباقي', 'Balance pending'];
    case 'balance_overdue': return ['الباقي متأخر', 'Balance overdue'];
    case 'partially_refunded': return ['استرداد جزئي', 'Partially refunded'];
    default: return [state, state];
  }
}

export function BookingPaymentsPanel(props: {
  terms: AgendaServicePaymentDto | null;
  status: AgendaPaymentStatusDto | null;
  payments: AgendaPaymentDto[];
  onSaveTerms: (terms: AgendaServicePaymentDto | null) => void;
  onSaveConfig: (config: AgendaPaymentConfigDto | null) => void;
  onRetry: (appointmentId: string) => void;
  onMarkPaid: (appointmentId: string) => void;
  onRequestRefund: (appointmentId: string) => void;
  onCompleteRefund: (appointmentId: string, amountMinor?: number) => void;
}) {
  const { tr } = useLocale();
  const [priced, setPriced] = useState(props.terms !== null);
  const [amountText, setAmountText] = useState(
    props.terms ? (props.terms.amountMinor / 100).toFixed(2) : '');
  const [currencyText, setCurrencyText] = useState(props.terms?.currency ?? 'EGP');
  const [depositMode, setDepositMode] = useState<'none' | 'amount' | 'percent'>(
    props.terms?.deposit?.kind ?? 'none');
  const [depositText, setDepositText] = useState(
    props.terms?.deposit?.kind === 'amount' ? (props.terms.deposit.amountMinor / 100).toFixed(2)
      : props.terms?.deposit?.kind === 'percent' ? String(props.terms.deposit.percent) : '');
  const [dueHoursText, setDueHoursText] = useState(
    String(props.terms?.deposit?.balanceDueHoursBefore ?? 0));
  const [refundText, setRefundText] = useState<Record<string, string>>({});
  const config = props.status?.config;
  const [configForm, setConfigForm] = useState({
    checkoutEndpointEnv: config?.checkoutEndpointEnv ?? '',
    apiSecretEnv: config?.apiSecretEnv ?? '',
    webhookSecretEnv: config?.webhookSecretEnv ?? '',
  });
  const counts = props.status?.counts;
  const countText = counts
    ? Object.entries(counts).filter(([, n]) => n > 0)
      .map(([state, n]) => `${tr(...paymentStateLabel(state))}: ${n}`).join(' · ')
    : '';
  const saveTerms = () => {
    if (!priced) {
      props.onSaveTerms(null);
      return;
    }
    const amountMinor = Math.round(Number(amountText) * 100);
    const dueHours = Math.round(Number(dueHoursText));
    const withDue = dueHours > 0 ? { balanceDueHoursBefore: dueHours } : {};
    const deposit = depositMode === 'amount'
      ? { kind: 'amount' as const, amountMinor: Math.round(Number(depositText) * 100), ...withDue }
      : depositMode === 'percent'
        ? { kind: 'percent' as const, percent: Math.round(Number(depositText)), ...withDue }
        : null;
    props.onSaveTerms({ amountMinor, currency: currencyText.trim().toUpperCase(), deposit });
  };
  return (
    <section className="wa-agenda-panel" aria-label={tr('مدفوعات الحجوزات', 'Booking payments')}>
      <h3>{tr('مدفوعات الحجوزات', 'Booking payments')}</h3>
      <p className="wa-agenda-hint">
        {tr('الدفع اختياري ومطفأ افتراضيًا. عند تسعير خدمة يبقى الحجز «بانتظار الدفع» حتى يؤكد مزوّد الدفع عبر webhook موقّع؛ روابط الدفع مستضافة لدى المزوّد ولا تصلنا بيانات بطاقات أبدًا. الاسترداد يدوي: أكمله لدى المزوّد ثم علّمه كمكتمل هنا.',
          'Payments are off by default. A priced service holds bookings payment_pending until the provider confirms by signed webhook; checkout links are hosted by the provider and card data never reaches this system. Refunds are manual: complete the refund at the provider, then mark it done here.')}
      </p>
      <p className="wa-agenda-hint">
        {props.status?.checkoutResolvable && props.status.webhookConfigured
          ? tr('خانة الدفع جاهزة: رابط الدفع والـ webhook يعملان.', 'Payment slot ready: checkout and webhook resolve.')
          : props.status?.configured
            ? tr('خانة الدفع مهيأة لكن متغيرات البيئة لا تكتمل بعد — الحجوزات المسعّرة ستنتظر بلا رابط دفع.', 'Payment slot configured but its env vars do not resolve yet — priced holds will wait without a checkout link.')
            : tr('خانة الدفع غير مهيأة.', 'Payment slot not configured.')}
        {countText ? ` ${countText}` : ''}
      </p>
      <div className="wa-agenda-form">
        <label>
          <input type="checkbox" checked={priced} onChange={event => setPriced(event.target.checked)} />{' '}
          {tr('هذه الخدمة مدفوعة', 'This service is priced')}
        </label>
        {priced && (
          <>
            <label>
              {tr('السعر', 'Price')}
              <input value={amountText} onChange={event => setAmountText(event.target.value)}
                inputMode="decimal" placeholder="250.00" />
            </label>
            <label>
              {tr('العملة (ISO)', 'Currency (ISO)')}
              <input value={currencyText} onChange={event => setCurrencyText(event.target.value)}
                placeholder="EGP" maxLength={3} />
            </label>
            <label>
              {tr('العربون', 'Deposit')}
              <select value={depositMode}
                onChange={event => {
                  const value = event.target.value;
                  if (value === 'none' || value === 'amount' || value === 'percent') setDepositMode(value);
                }}>
                <option value="none">{tr('بدون عربون (دفع كامل)', 'No deposit (full payment)')}</option>
                <option value="amount">{tr('مبلغ ثابت', 'Fixed amount')}</option>
                <option value="percent">{tr('نسبة من السعر', 'Percent of price')}</option>
              </select>
            </label>
            {depositMode !== 'none' && (
              <>
                <label>
                  {depositMode === 'amount' ? tr('مبلغ العربون', 'Deposit amount') : tr('نسبة العربون %', 'Deposit percent %')}
                  <input value={depositText} onChange={event => setDepositText(event.target.value)}
                    inputMode="decimal" placeholder={depositMode === 'amount' ? '100.00' : '40'} />
                </label>
                <label>
                  {tr('الباقي يستحق قبل الموعد بساعات', 'Balance due hours before appointment')}
                  <input value={dueHoursText} onChange={event => setDueHoursText(event.target.value)}
                    inputMode="numeric" placeholder="0" />
                </label>
              </>
            )}
          </>
        )}
        <span className="wa-agenda-form-actions">
          <button type="button" className="wa-secondary-button" onClick={saveTerms}>
            {tr('حفظ سعر الخدمة', 'Save service price')}
          </button>
        </span>
      </div>
      <div className="wa-agenda-form">
        <label>
          {tr('متغير رابط إنشاء الدفع', 'Checkout endpoint env')}
          <input value={configForm.checkoutEndpointEnv}
            onChange={event => setConfigForm({ ...configForm, checkoutEndpointEnv: event.target.value })}
            placeholder="PAY_CHECKOUT_URL" />
        </label>
        <label>
          {tr('متغير سر الـ API', 'API secret env')}
          <input value={configForm.apiSecretEnv}
            onChange={event => setConfigForm({ ...configForm, apiSecretEnv: event.target.value })}
            placeholder="PAY_API_SECRET" />
        </label>
        <label>
          {tr('متغير سر الـ webhook', 'Webhook secret env')}
          <input value={configForm.webhookSecretEnv}
            onChange={event => setConfigForm({ ...configForm, webhookSecretEnv: event.target.value })}
            placeholder="PAY_WEBHOOK_SECRET" />
        </label>
        <span className="wa-agenda-form-actions">
          <button type="button" className="wa-secondary-button"
            onClick={() => props.onSaveConfig({
              checkoutEndpointEnv: configForm.checkoutEndpointEnv.trim(),
              apiSecretEnv: configForm.apiSecretEnv.trim(),
              webhookSecretEnv: configForm.webhookSecretEnv.trim(),
            })}>
            {tr('حفظ خانة الدفع', 'Save payment slot')}
          </button>
          {props.status?.configured && (
            <button type="button" className="wa-secondary-button" onClick={() => props.onSaveConfig(null)}>
              {tr('إيقاف المدفوعات', 'Turn payments off')}
            </button>
          )}
        </span>
      </div>
      {props.payments.length > 0 && (
        <ul className="wa-agenda-deliveries">
          {props.payments.slice(0, 20).map(payment => (
            <li key={payment.id}>
              <span>
                {tr(...paymentStateLabel(payment.state))} · {(payment.amountMinor / 100).toFixed(2)} {payment.currency}
                {payment.depositMinor !== null && (
                  <> · {tr('عربون', 'deposit')} {(payment.depositMinor / 100).toFixed(2)}
                    {' · '}{tr('باقي', 'balance')} {(payment.balanceMinor / 100).toFixed(2)}</>
                )}
                {payment.refundedMinor > 0 && (
                  <> · {tr('مُسترد', 'refunded')} {(payment.refundedMinor / 100).toFixed(2)}</>
                )}
                {' · '}{payment.contactId.replace('@s.whatsapp.net', '')}
                {payment.lastError ? ` · ${payment.lastError}` : ''}
                {payment.balanceLastError ? ` · ${payment.balanceLastError}` : ''}
              </span>
              <span className="wa-agenda-form-actions">
                {payment.checkoutUrl && (
                  <a href={payment.checkoutUrl} target="_blank" rel="noopener noreferrer">
                    {tr('رابط الدفع', 'Payment link')}
                  </a>
                )}
                {payment.balanceCheckoutUrl && (
                  <a href={payment.balanceCheckoutUrl} target="_blank" rel="noopener noreferrer">
                    {tr('رابط الباقي', 'Balance link')}
                  </a>
                )}
                {(payment.state === 'pending' || payment.state === 'failed' ||
                  payment.state === 'deposit_paid' || payment.state === 'balance_pending' ||
                  payment.state === 'balance_overdue') && (
                  <>
                    <button type="button" className="wa-agenda-mini" onClick={() => props.onRetry(payment.reservationId)}>
                      {tr('رابط جديد', 'New link')}
                    </button>
                    <button type="button" className="wa-agenda-mini" onClick={() => props.onMarkPaid(payment.reservationId)}>
                      {tr('تعليم كمدفوع', 'Mark paid')}
                    </button>
                  </>
                )}
                {(payment.state === 'paid' || payment.state === 'paid_manual' ||
                  payment.state === 'deposit_paid' || payment.state === 'balance_pending' ||
                  payment.state === 'balance_overdue') && (
                  <button type="button" className="wa-agenda-mini" onClick={() => props.onRequestRefund(payment.reservationId)}>
                    {tr('طلب استرداد', 'Request refund')}
                  </button>
                )}
                {(payment.state === 'refund_pending' || payment.state === 'partially_refunded') && (
                  <>
                    <input value={refundText[payment.id] ?? ''}
                      onChange={event => setRefundText({ ...refundText, [payment.id]: event.target.value })}
                      inputMode="decimal" placeholder={tr('جزئي (اختياري)', 'Partial (optional)')} />
                    <button type="button" className="wa-agenda-mini" onClick={() => {
                      const text = (refundText[payment.id] ?? '').trim();
                      props.onCompleteRefund(payment.reservationId,
                        text ? Math.round(Number(text) * 100) : undefined);
                    }}>
                      {tr('اكتمل الاسترداد', 'Refund done')}
                    </button>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
