import type { SalesOrder } from './types';

/**
 * #943: the delivery window the owner states, in whole days after the order was placed. There is
 * no default: with no window set, no estimate exists and the agent states no date.
 */
export interface DeliveryEstimateWindow {
  minDays: number;
  maxDays: number;
}

export const MAX_DELIVERY_ESTIMATE_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const TERMINAL_STATUSES = new Set<SalesOrder['status']>(['delivered', 'cancelled', 'refunded']);

export class InvalidDeliveryEstimateError extends Error {}

const isDayCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_DELIVERY_ESTIMATE_DAYS;

/**
 * Reads an owner-supplied window. null clears it; anything else must be whole days from 0 to 60
 * with the first not after the second.
 */
export function parseDeliveryEstimate(raw: unknown): DeliveryEstimateWindow | null {
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InvalidDeliveryEstimateError('deliveryEstimateDays must be {minDays, maxDays} or null');
  }
  const { minDays, maxDays } = raw as Record<string, unknown>;
  if (!isDayCount(minDays) || !isDayCount(maxDays)) {
    throw new InvalidDeliveryEstimateError(`deliveryEstimateDays needs whole days from 0 to ${MAX_DELIVERY_ESTIMATE_DAYS}`);
  }
  if (minDays > maxDays) throw new InvalidDeliveryEstimateError('deliveryEstimateDays.minDays is after maxDays');
  return { minDays, maxDays };
}

/** The window as stored: both columns set, or none. */
export function storedDeliveryEstimate(minDays: number | null, maxDays: number | null): DeliveryEstimateWindow | null {
  return minDays === null || maxDays === null ? null : { minDays, maxDays };
}

/**
 * The estimate for one order, only while the order is still on its way and only when the owner
 * set a window; absent otherwise, so nothing invents a date.
 */
export function estimatedDelivery(
  order: Pick<SalesOrder, 'status' | 'createdAt'>,
  window: DeliveryEstimateWindow | null | undefined
): { earliest: number; latest: number; isEstimate: true } | undefined {
  if (!window || TERMINAL_STATUSES.has(order.status)) return undefined;
  return {
    earliest: order.createdAt + window.minDays * DAY_MS,
    latest: order.createdAt + window.maxDays * DAY_MS,
    isEstimate: true,
  };
}
