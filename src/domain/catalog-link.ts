/**
 * #970: the owner's WhatsApp catalog link. Only the exact `https://wa.me/c/<7 to 15 digits>` form
 * is accepted: no other scheme, host, path, query, fragment, whitespace or non-ASCII digit. The
 * agent may offer the link only as configured; it never builds one from a number it read.
 */
const CATALOG_LINK = /^https:\/\/wa\.me\/c\/[0-9]{7,15}$/;

export function isCatalogLink(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && CATALOG_LINK.test(value);
}

/** The catalog link offering is off unless WA_CATALOG_LINK is on; turning it off is the kill switch. */
export function catalogLinkEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const value = env.WA_CATALOG_LINK;
  return value === '1' || value === 'true';
}

/** The link the agent may offer right now, or undefined when the flag is off or no valid link is set. */
export function offerableCatalogLink(
  persona: { catalogLink?: string },
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  return catalogLinkEnabled(env) && isCatalogLink(persona.catalogLink) ? persona.catalogLink : undefined;
}
