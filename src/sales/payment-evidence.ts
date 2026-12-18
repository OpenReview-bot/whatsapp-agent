import { isRecord } from '../domain/sqlite-values';

export const CAPTURED_PAYMENT_EVENT = 'order.payment_captured';
export const PAYMENT_PREVIEW_WINDOW_MS = 30 * 86_400_000;
export const PAYMENT_PREVIEW_LIMIT = 200;

const PREVIEW_CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

export function isPreviewCurrency(value: unknown): value is string {
  return typeof value === 'string' && PREVIEW_CURRENCIES.has(value)
    && new Intl.NumberFormat('en', { style: 'currency', currency: value }).resolvedOptions().maximumFractionDigits === 2;
}

/** The signed generic store contract must state a completed payment explicitly. */
export function capturedPaymentTime(provider: string, payload: Record<string, unknown>, now: number): number | undefined {
  if (provider !== 'generic' || payload.type !== CAPTURED_PAYMENT_EVENT ||
    typeof payload.event_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(payload.event_id) ||
    !isRecord(payload.order)) return undefined;
  const raw = payload.order;
  if (raw.status !== 'paid' || (raw.payment_status !== undefined && raw.payment_status !== 'paid') ||
    typeof raw.total_cents !== 'number' || !Number.isSafeInteger(raw.total_cents) || raw.total_cents < 1 ||
    !isPreviewCurrency(raw.currency)) return undefined;
  const time = raw.paid_at_ms;
  return typeof time === 'number' && Number.isSafeInteger(time) && time > 0 && time <= now ? time : undefined;
}

export interface PaymentEvidencePreview {
  confirmedOrders: number;
  unlinkedOrders: number;
  conflictingOrders: number;
  totalMinorByCurrency: Record<string, number>;
  /** At most one bounded page of recent signed settlement events was examined. */
  truncated: boolean;
}

interface PaymentRow {
  orderKey: string;
  at: number;
  linked: boolean;
  amount: number;
  currency: string;
  orderAmount: number;
  orderCurrency: string;
}

export function summarizePaymentRows(rows: readonly PaymentRow[], truncated: boolean): PaymentEvidencePreview {
  const preview: PaymentEvidencePreview = {
    confirmedOrders: 0, unlinkedOrders: 0, conflictingOrders: 0, totalMinorByCurrency: {}, truncated,
  };
  const receipts = new Map<string, { row: PaymentRow; conflict: boolean }>();
  for (const row of rows) {
    const existing = receipts.get(row.orderKey);
    const inconsistent = row.amount !== row.orderAmount || row.currency !== row.orderCurrency
      || !Number.isSafeInteger(row.amount) || row.amount < 1 || !isPreviewCurrency(row.currency);
    if (!existing) receipts.set(row.orderKey, { row, conflict: inconsistent });
    else if (inconsistent || existing.row.at !== row.at || existing.row.amount !== row.amount ||
        existing.row.currency !== row.currency) existing.conflict = true;
  }
  for (const { row, conflict } of receipts.values()) {
    if (conflict) {
      preview.conflictingOrders += 1;
    } else if (!row.linked) {
      preview.unlinkedOrders += 1;
    } else {
      const sum = (preview.totalMinorByCurrency[row.currency] ?? 0) + row.amount;
      if (!Number.isSafeInteger(sum)) throw new RangeError('Payment total is outside the preview range');
      preview.totalMinorByCurrency[row.currency] = sum;
      preview.confirmedOrders += 1;
    }
  }
  return preview;
}
