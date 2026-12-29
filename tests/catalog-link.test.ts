import { describe, expect, it } from 'bun:test';
import { isPersonaPatch } from '../src/domain/assistant-settings';
import { catalogLinkEnabled, isCatalogLink, offerableCatalogLink } from '../src/domain/catalog-link';

const LINK = 'https://wa.me/c/201000000123';

describe('catalog link validation (#970)', () => {
  it('accepts only the exact wa.me/c digit form', () => {
    expect(isCatalogLink(LINK)).toBe(true);
    expect(isCatalogLink('https://wa.me/c/1234567')).toBe(true);
    for (const bad of [
      'http://wa.me/c/201000000123', 'https://wa.me/c/123456', 'https://wa.me/c/1234567890123456',
      'https://evil.example/c/201000000123', 'https://wa.me.evil.example/c/201000000123',
      'https://wa.me/c/201000000123?x=1', 'https://wa.me/c/201000000123#a', 'https://wa.me/c/201000000123/',
      ' https://wa.me/c/201000000123', 'https://wa.me/c/201000000123\n', 'https://wa.me/201000000123',
      'https://wa.me/c/٢٠١٠٠٠٠٠٠١٢٣', 'https://WA.ME/c/201000000123', 42, null,
    ]) {
      expect(isCatalogLink(bad)).toBe(false);
    }
  });

  it('lets the owner set or clear it through a persona patch, and refuses anything else', () => {
    expect(isPersonaPatch({ catalogLink: LINK })).toBe(true);
    expect(isPersonaPatch({ catalogLink: '' })).toBe(true);
    expect(isPersonaPatch({ catalogLink: 'https://evil.example/c/201000000123' })).toBe(false);
  });

  it('offers the link only with the flag on and a valid link set', () => {
    expect(catalogLinkEnabled({})).toBe(false);
    expect(offerableCatalogLink({ catalogLink: LINK }, {})).toBeUndefined();
    expect(offerableCatalogLink({ catalogLink: LINK }, { WA_CATALOG_LINK: '1' })).toBe(LINK);
    expect(offerableCatalogLink({ catalogLink: '' }, { WA_CATALOG_LINK: '1' })).toBeUndefined();
    expect(offerableCatalogLink({ catalogLink: 'https://evil.example/c/1' }, { WA_CATALOG_LINK: '1' })).toBeUndefined();
  });
});
