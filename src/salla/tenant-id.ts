/**
 * Salla merchant identity for the control plane (docs/salla/01 §5.1, docs/salla/02 §4.2).
 *
 * A merchant id becomes part of a brand id and a directory name, so it is accepted only as the
 * canonical decimal integer Salla sends: no sign, no leading zero, at most 20 digits. Anything else
 * (`..`, `/`, spaces, letters, an empty value) is refused before it can reach storage or a path.
 */

const MERCHANT_ID = /^[1-9][0-9]{0,19}$/;

/** The canonical merchant id, from the string or number Salla sends; undefined when malformed. */
export function parseMerchantId(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return undefined;
    return String(raw);
  }
  if (typeof raw !== 'string') return undefined;
  return MERCHANT_ID.test(raw) ? raw : undefined;
}

export function isMerchantId(raw: unknown): raw is string {
  return typeof raw === 'string' && MERCHANT_ID.test(raw);
}

function assertMerchantId(merchantId: string): string {
  if (!isMerchantId(merchantId)) throw new Error('Invalid Salla merchant id');
  return merchantId;
}

/** The Fable brand id a merchant's data is scoped to. */
export function brandIdForMerchant(merchantId: string): string {
  return `salla_${assertMerchantId(merchantId)}`;
}

/** The merchant's directory name under `${DATA_DIR}/tenants/`; never contains a separator. */
export function tenantDirName(merchantId: string): string {
  return brandIdForMerchant(merchantId);
}
