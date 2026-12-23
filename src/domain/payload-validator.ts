import type { LocationContactValidationError } from './location-contact-message';

/** Field checks shared by the location, contact card and live location validators. Split out of
 * location-contact-message.ts for #270. */

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Meta counts characters, not UTF-16 units; Arabic text and emoji must not overcount. */
export const charCount = (value: string): number => Array.from(value).length;

export const hasControlCharacter = (value: string): boolean => {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

export class Validator {
  readonly errors: LocationContactValidationError[] = [];

  fail(field: string, message: string): void {
    this.errors.push({ field, message });
  }

  unknownKeys(record: Record<string, unknown>, allowed: readonly string[], prefix: string): void {
    for (const key of Object.keys(record)) {
      if (!allowed.includes(key)) this.fail(prefix ? `${prefix}.${key}` : key, 'unknown field');
    }
  }

  text(value: unknown, field: string, max: number, required: boolean): string | undefined {
    if (value === undefined) {
      if (required) this.fail(field, 'is required');
      return undefined;
    }
    if (typeof value !== 'string' || !value.trim()) {
      this.fail(field, required ? 'must be a non-empty string' : 'must be a non-empty string when present');
      return undefined;
    }
    const trimmed = value.trim();
    if (charCount(trimmed) > max) {
      this.fail(field, `must be at most ${max} characters`);
      return undefined;
    }
    if (hasControlCharacter(trimmed)) {
      this.fail(field, 'must not contain control characters');
      return undefined;
    }
    return trimmed;
  }
}
