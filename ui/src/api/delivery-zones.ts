import { brandPath, brandRequest, isRecordObj, type BrandScope } from './http';
import { type ContractOutput, array, boolean, fields, oneOf, optionalNumber, number, string, strings } from './response-contract-primitives';

/** #969: the owner's delivery zones, as the zone routes return them. */
const zone = fields({
  id: string, name: string, aliases: strings, feeMinor: number, currency: string,
  freeAboveMinor: optionalNumber, estimatedMinutes: optionalNumber, archived: boolean,
});
const addedZone = fields({ id: string, name: string, aliases: strings, feeMinor: number, currency: string, freeAboveMinor: optionalNumber, estimatedMinutes: optionalNumber });
const foundQuote = fields({ outcome: oneOf('quote'), zoneId: string, zoneName: string, feeMinor: number, currency: string, freeAboveMinor: optionalNumber, estimatedMinutes: optionalNumber });
const quote = (value: unknown): value is DeliveryQuoteView => {
  if (!isRecordObj(value)) return false;
  if (value.outcome === 'unknown_area') return true;
  if (value.outcome === 'ambiguous') return strings(value.candidates);
  return foundQuote(value);
};

export type DeliveryZoneView = ContractOutput<typeof zone>;
export type DeliveryQuoteView =
  | { outcome: 'quote'; zoneId: string; zoneName: string; feeMinor: number; currency: string; freeAboveMinor?: number; estimatedMinutes?: number }
  | { outcome: 'ambiguous'; candidates: string[] }
  | { outcome: 'unknown_area' };

export interface DeliveryZoneInputView {
  name: string;
  aliases?: string[];
  feeMinor: number;
  currency: string;
  freeAboveMinor?: number | null;
  estimatedMinutes?: number | null;
}

const path = (scope: BrandScope, suffix = '') => brandPath(scope, `/sales/delivery-zones${suffix}`);

export const deliveryZonesApi = {
  list(scope: BrandScope, includeArchived = false) {
    return brandRequest(scope, path(scope, includeArchived ? '?includeArchived=1' : ''), fields({ zones: array(zone) }));
  },
  add(scope: BrandScope, zones: DeliveryZoneInputView[]) {
    return brandRequest(scope, path(scope), fields({ zones: array(addedZone) }), 'POST', { zones });
  },
  archive(scope: BrandScope, id: string) {
    return brandRequest(scope, path(scope, `/${encodeURIComponent(id)}/archive`), fields({ archived: boolean }), 'POST');
  },
  preview(scope: BrandScope, area: string) {
    return brandRequest(scope, path(scope, `/preview?area=${encodeURIComponent(area)}`), fields({ quote }));
  },
};

const amount = (value: string | undefined): number | null =>
  value === undefined || value === '' ? null : Number(value.replace(/[٠-٩]/gu, (digit) => String(digit.charCodeAt(0) - 0x0660)));
const valid = (value: number | null): boolean => value === null || (Number.isFinite(value) && value >= 0);

/**
 * Reads pasted lines, one zone each: "Area, fee" with an optional free-above amount and minutes,
 * amounts in the currency's main unit ("Nasr City, 50, 1000, 120"). A line that cannot be read is
 * reported by number and nothing is sent.
 */
export function parseZoneLines(text: string, currency: string): { zones: DeliveryZoneInputView[] } | { badLine: number } {
  const zones: DeliveryZoneInputView[] = [];
  const lines = text.split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line) continue;
    const [name, fee, freeAbove, minutes] = line.split(/[,،|\t]/u).map((part) => part.trim());
    const feeValue = amount(fee);
    const freeValue = amount(freeAbove);
    const minutesValue = amount(minutes);
    if (!name || feeValue === null || !valid(feeValue) || !valid(freeValue) || !valid(minutesValue)) return { badLine: index + 1 };
    zones.push({
      name, feeMinor: Math.round(feeValue * 100), currency,
      ...(freeValue !== null ? { freeAboveMinor: Math.round(freeValue * 100) } : {}),
      ...(minutesValue !== null ? { estimatedMinutes: Math.round(minutesValue) } : {}),
    });
  }
  return { zones };
}
