import { describe, expect, it } from 'bun:test';
import {
  buildBaileysContactsContent,
  buildBaileysLocationContent,
  buildMetaContactsMessage,
  buildMetaLocationMessage,
  buildVCard,
  renderContactSummary,
  renderLocationSummary,
  validateContactCardPayload,
  validateLocationPayload,
} from '../src/domain/location-contact-message';

describe('#498 location payload validation', () => {
  it('accepts boundary coordinates and trims name/address', () => {
    const result = validateLocationPayload({ latitude: 90, longitude: -180, name: '  Shop  ', address: ' 1 Main St ' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ latitude: 90, longitude: -180, name: 'Shop', address: '1 Main St' });
    }
    expect(validateLocationPayload({ latitude: -90, longitude: 180 }).ok).toBe(true);
    expect(validateLocationPayload({ latitude: 0, longitude: 0 }).ok).toBe(true);
  });

  it('fails closed outside coordinate ranges and on non-finite values', () => {
    for (const bad of [
      { latitude: 90.000001, longitude: 0 },
      { latitude: -90.5, longitude: 0 },
      { latitude: 0, longitude: 180.000001 },
      { latitude: 0, longitude: -181 },
      { latitude: Number.NaN, longitude: 0 },
      { latitude: 0, longitude: Number.POSITIVE_INFINITY },
      { latitude: '30.04', longitude: 31.23 },
      { longitude: 31.23 },
      { latitude: 30.04 },
      null,
      '30,31',
    ]) {
      const result = validateLocationPayload(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  it('bounds name/address and rejects control characters and unknown fields', () => {
    expect(validateLocationPayload({ latitude: 1, longitude: 2, name: 'x'.repeat(101) }).ok).toBe(false);
    expect(validateLocationPayload({ latitude: 1, longitude: 2, address: 'x'.repeat(301) }).ok).toBe(false);
    expect(validateLocationPayload({ latitude: 1, longitude: 2, name: 'a\u0007b' }).ok).toBe(false);
    expect(validateLocationPayload({ latitude: 1, longitude: 2, url: 'https://x.example' }).ok).toBe(false);
    expect(validateLocationPayload({ latitude: 1, longitude: 2, name: '   ' }).ok).toBe(false);
  });
});

describe('#498 contact card validation', () => {
  it('normalizes phones through the canonical phone machinery', () => {
    const result = validateContactCardPayload({
      displayName: 'Shop Support',
      phones: [{ phone: '0100 123 4567' }, { phone: '+20 100 123 4568', type: 'WORK' }],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.phones[0]).toEqual({ phone: '+201001234567', waId: '201001234567' });
      expect(result.value.phones[1]).toEqual({ phone: '+201001234568', type: 'WORK', waId: '201001234568' });
    }
  });

  it('requires a display name and 1-5 valid phones, failing closed otherwise', () => {
    for (const bad of [
      { phones: [{ phone: '+201001234567' }] },
      { displayName: 'X', phones: [] },
      { displayName: 'X', phones: [{ phone: 'not-a-phone' }] },
      { displayName: 'X', phones: [{ phone: '123' }] },
      { displayName: 'X', phones: Array.from({ length: 6 }, () => ({ phone: '+201001234567' })) },
      { displayName: 'X', phones: [{ phone: '+201001234567', type: 'FAX' }] },
      { displayName: 'x'.repeat(101), phones: [{ phone: '+201001234567' }] },
      { displayName: 'X', phones: [{ phone: '+201001234567' }], secret: 'nope' },
    ]) {
      expect(validateContactCardPayload(bad).ok).toBe(false);
    }
  });

  it('bounds optional fields: emails, url, organization', () => {
    const base = { displayName: 'X', phones: [{ phone: '+201001234567' }] };
    expect(validateContactCardPayload({ ...base, emails: ['a@b.example', 'bad'] }).ok).toBe(false);
    expect(validateContactCardPayload({ ...base, emails: ['a@b.example'] }).ok).toBe(true);
    expect(validateContactCardPayload({ ...base, emails: Array.from({ length: 4 }, () => 'a@b.example') }).ok).toBe(false);
    expect(validateContactCardPayload({ ...base, url: 'http://example.com' }).ok).toBe(false);
    expect(validateContactCardPayload({ ...base, url: 'https://user:pass@example.com' }).ok).toBe(false);
    expect(validateContactCardPayload({ ...base, url: 'https://example.com' }).ok).toBe(true);
    expect(validateContactCardPayload({ ...base, organization: 'x'.repeat(101) }).ok).toBe(false);
  });
});

describe('#498 vCard building', () => {
  it('escapes untrusted names so CRLF cannot inject vCard fields', () => {
    // Validation fails closed on control characters...
    expect(validateContactCardPayload({
      displayName: 'Evil\r\nTEL:+999999999;X',
      phones: [{ phone: '+201001234567' }],
    }).ok).toBe(false);
    // ...and the builder still escapes as defense in depth for payloads
    // constructed inside the process.
    const vcard = buildVCard({
      displayName: 'Evil\r\nTEL:+999999999;X',
      organization: 'A,B;C\\D',
      phones: [{ phone: '+201001234567', waId: '201001234567' }],
    });
    const lines = vcard.split('\r\n');
    expect(lines[0]).toBe('BEGIN:VCARD');
    expect(lines.at(-1)).toBe('END:VCARD');
    // Exactly one TEL line: the injected one is escaped into the FN value.
    expect(lines.filter((line) => line.startsWith('TEL'))).toHaveLength(1);
    expect(lines.some((line) => line.startsWith('FN:'))).toBe(true);
    expect(vcard).toContain('\\nTEL');
    expect(vcard).toContain('A\\,B\\;C\\\\D');
  });

  it('folds long lines at 75 octets and stays linear on adversarial input', () => {
    const validated = validateContactCardPayload({
      displayName: 'أ'.repeat(90),
      organization: '\\,;'.repeat(30),
      phones: [{ phone: '+201001234567' }],
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const vcard = buildVCard(validated.value);
    for (const line of vcard.split('\r\n')) {
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    }
    // Unfolding restores the escaped values.
    const unfolded = vcard.replace(/\r\n /g, '');
    expect(unfolded).toContain(`FN:${'أ'.repeat(90)}`);

    const start = performance.now();
    const adversarial = validateContactCardPayload({
      displayName: '\\'.repeat(5000),
      phones: [{ phone: '+201001234567' }],
    });
    expect(adversarial.ok).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('emits typed phones with waid and only owner-selected fields', () => {
    const validated = validateContactCardPayload({
      displayName: 'Shop',
      organization: 'Acme',
      phones: [{ phone: '+201001234567', type: 'CELL' }],
      emails: ['hi@acme.example'],
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const vcard = buildVCard(validated.value);
    expect(vcard).toContain('TEL;TYPE=CELL;waid=201001234567:+201001234567');
    expect(vcard).toContain('ORG:Acme');
    expect(vcard).toContain('EMAIL:hi@acme.example');
    expect(vcard).not.toContain('NOTE');
    expect(vcard).not.toContain('ADR');
  });
});

describe('#498 transport builders', () => {
  it('builds Meta location and contacts messages', () => {
    const location = validateLocationPayload({ latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' });
    expect(location.ok).toBe(true);
    if (location.ok) {
      expect(buildMetaLocationMessage('201001234567', location.value)).toEqual({
        messaging_product: 'whatsapp',
        to: '201001234567',
        type: 'location',
        location: { latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' },
      });
    }
    const contact = validateContactCardPayload({
      displayName: 'Shop Support',
      firstName: 'Shop',
      lastName: 'Support',
      organization: 'Acme',
      phones: [{ phone: '0100 123 4567', type: 'WORK' }],
      emails: ['hi@acme.example'],
    });
    expect(contact.ok).toBe(true);
    if (contact.ok) {
      const message = buildMetaContactsMessage('201001234567', contact.value);
      expect(message.type).toBe('contacts');
      expect(message.contacts[0]?.name.formatted_name).toBe('Shop Support');
      expect(message.contacts[0]?.phones[0]).toEqual({ phone: '+201001234567', type: 'WORK', wa_id: '201001234567' });
      expect(message.contacts[0]?.emails).toEqual([{ email: 'hi@acme.example' }]);
      expect(message.contacts[0]?.org).toEqual({ company: 'Acme' });
    }
  });

  it('builds Baileys location and contacts content', () => {
    const location = validateLocationPayload({ latitude: 30.0444, longitude: 31.2357, name: 'Shop' });
    expect(location.ok).toBe(true);
    if (location.ok) {
      expect(buildBaileysLocationContent(location.value)).toEqual({
        location: { degreesLatitude: 30.0444, degreesLongitude: 31.2357, name: 'Shop' },
      });
    }
    const contact = validateContactCardPayload({ displayName: 'Shop', phones: [{ phone: '+201001234567' }] });
    expect(contact.ok).toBe(true);
    if (contact.ok) {
      const content = buildBaileysContactsContent(contact.value);
      expect(content.contacts.displayName).toBe('Shop');
      expect(content.contacts.contacts[0]?.displayName).toBe('Shop');
      expect(content.contacts.contacts[0]?.vcard).toContain('BEGIN:VCARD');
    }
  });

  it('renders deterministic summaries used as intent text', () => {
    const location = validateLocationPayload({ latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' });
    expect(location.ok).toBe(true);
    if (location.ok) expect(renderLocationSummary(location.value)).toBe('[Location: Shop — Cairo (30.0444, 31.2357)]');
    const contact = validateContactCardPayload({ displayName: 'Shop', phones: [{ phone: '+201001234567' }] });
    expect(contact.ok).toBe(true);
    if (contact.ok) expect(renderContactSummary(contact.value)).toBe('[Contact: Shop · +201001234567]');
  });
});
