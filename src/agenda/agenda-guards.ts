/**
 * Small input guards and time constants shared by the owner agenda and its HTTP routes (#270).
 */

export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;
export const DIRECT_CHAT = /^\d{5,20}@s\.whatsapp\.net$/;

export function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,80}$/.test(value);
}

export function int(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function keys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}
