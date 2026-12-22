import { describe, expect, it } from 'bun:test';
import {
  SHAREABLE_LIMITS,
  detectShareRequest,
  materializeShareableCard,
  parseBaileysShareable,
  parseMetaShareable,
  parseShareSelection,
  parseVCard,
  resolveSharePayload,
  resolveShareSelection,
  shareSourceMetadata,
  validateBusinessLocations,
  validateShareableContactCards,
  type BusinessLocationSource,
  type ShareableContactCardSource,
} from '../src/domain/shareable-sources';

const cairo: BusinessLocationSource = {
  id: 'cairo-main', label: 'فرع القاهرة', enabled: true,
  location: { latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' },
};
const giza: BusinessLocationSource = {
  id: 'giza-branch', label: 'فرع الجيزة', enabled: true,
  location: { latitude: 30.0131, longitude: 31.2089, address: 'Giza' },
};
const support: ShareableContactCardSource = {
  id: 'support-card', label: 'الدعم الفني', enabled: true,
  card: { displayName: 'Shop Support', phones: [{ phone: '+201001234567', waId: '201001234567' }] },
};

describe('#622 owner-configured shareable sources', () => {
  it('accepts valid business locations and rejects out-of-bounds coordinates at save', () => {
    expect(validateBusinessLocations([cairo]).ok).toBe(true);
    const bad = validateBusinessLocations([{ ...cairo, location: { latitude: 91, longitude: 31 } }]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.some((e) => e.field.includes('latitude'))).toBe(true);
    const badLng = validateBusinessLocations([{ ...cairo, location: { latitude: 30, longitude: -181 } }]);
    expect(badLng.ok).toBe(false);
  });

  it('rejects unknown keys, duplicate ids and oversized lists', () => {
    expect(validateBusinessLocations([{ ...cairo, extra: 1 }]).ok).toBe(false);
    expect(validateBusinessLocations([cairo, cairo]).ok).toBe(false);
    const many = Array.from({ length: SHAREABLE_LIMITS.maxLocations + 1 }, (_, i) => ({
      ...cairo, id: `loc-${i}`,
    }));
    expect(validateBusinessLocations(many).ok).toBe(false);
    expect(validateBusinessLocations([{ ...cairo, id: 'Bad Id!' }]).ok).toBe(false);
    expect(validateBusinessLocations([{ ...cairo, label: '' }]).ok).toBe(false);
  });

  it('validates shareable cards through the #621 card validator', () => {
    expect(validateShareableContactCards([support]).ok).toBe(true);
    expect(validateShareableContactCards([{ ...support, card: { displayName: 'X', phones: [] } }]).ok).toBe(false);
    expect(validateShareableContactCards('nope').ok).toBe(false);
  });

  it('materializes a card from a CRM contact with only the selected fields', () => {
    const result = materializeShareableCard(
      { name: 'Ahmed Samy', phoneNumber: '+201112223334' },
      ['name', 'phone'],
      { organization: 'ACME', email: 'a@example.com' },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.displayName).toBe('Ahmed Samy');
      expect(result.value.phones[0]?.phone).toBe('+201112223334');
      expect(result.value.organization).toBeUndefined();
      expect(result.value.emails).toBeUndefined();
    }
    const withOrg = materializeShareableCard(
      { name: 'Ahmed Samy', phoneNumber: '201112223334' },
      ['name', 'phone', 'organization', 'email'],
      { organization: 'ACME', email: 'a@example.com' },
    );
    expect(withOrg.ok && withOrg.value.organization).toBe('ACME');
    expect(withOrg.ok && withOrg.value.emails).toEqual(['a@example.com']);
    // A card without the phone field can never validate: phones are mandatory.
    expect(materializeShareableCard({ name: 'X', phoneNumber: '+201112223334' }, ['name']).ok).toBe(false);
    expect(materializeShareableCard({ name: 'X' }, ['name', 'phone']).ok).toBe(false);
  });

  it('exposes metadata without coordinates or phone numbers', () => {
    const meta = shareSourceMetadata({ businessLocations: [cairo], shareableContactCards: [support] });
    expect(meta).toEqual([
      { id: 'cairo-main', kind: 'location', label: 'فرع القاهرة', enabled: true, hasAddress: true },
      { id: 'support-card', kind: 'contact', label: 'الدعم الفني', enabled: true },
    ]);
    expect(JSON.stringify(meta)).not.toContain('30.0444');
    expect(JSON.stringify(meta)).not.toContain('201001234567');
  });
});

describe('#622 deterministic share-request detection', () => {
  it('detects location and contact requests in Arabic and English', () => {
    expect(detectShareRequest('ابعتلي اللوكيشن')).toEqual({ location: true, contact: false });
    expect(detectShareRequest('فين مكانكم؟')).toEqual({ location: true, contact: false });
    expect(detectShareRequest('Where are you located?')).toEqual({ location: true, contact: false });
    expect(detectShareRequest('send me your location please')).toEqual({ location: true, contact: false });
    expect(detectShareRequest('ابعت رقم التواصل')).toEqual({ location: false, contact: true });
    expect(detectShareRequest('share your contact card')).toEqual({ location: false, contact: true });
    expect(detectShareRequest('ممكن اللوكيشن ورقم التواصل؟')).toEqual({ location: true, contact: true });
  });

  it('does not fire on shipping-address talk or unrelated text', () => {
    expect(detectShareRequest('عايز أغير عنوان الشحن بتاع الطلب')).toEqual({ location: false, contact: false });
    expect(detectShareRequest('what is the delivery address policy?')).toEqual({ location: false, contact: false });
    expect(detectShareRequest('تمام، العنوان 15 شارع 9')).toEqual({ location: false, contact: false });
    expect(detectShareRequest('العنوان ايه؟')).toEqual({ location: true, contact: false });
    expect(detectShareRequest('شكرا جدا')).toEqual({ location: false, contact: false });
    expect(detectShareRequest('')).toEqual({ location: false, contact: false });
  });

  it('stays linear on long adversarial input', () => {
    const hostile = `${'ابعت '.repeat(4000)}${'x'.repeat(4000)}`;
    const started = performance.now();
    detectShareRequest(hostile);
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe('#622 selection resolution', () => {
  const sources = { businessLocations: [cairo, giza], shareableContactCards: [support] };

  it('selects the only enabled source', () => {
    expect(resolveShareSelection({ businessLocations: [cairo] }, 'location', 'ابعت اللوكيشن'))
      .toEqual({ status: 'selected', selection: { kind: 'location', sourceId: 'cairo-main' } });
  });

  it('reports none when nothing is configured or everything is disabled', () => {
    expect(resolveShareSelection({}, 'location', 'x')).toEqual({ status: 'none' });
    expect(resolveShareSelection({ businessLocations: [{ ...cairo, enabled: false }] }, 'location', 'x'))
      .toEqual({ status: 'none' });
  });

  it('disambiguates by the label the customer named, else stays ambiguous', () => {
    expect(resolveShareSelection(sources, 'location', 'ابعت لوكيشن فرع الجيزة'))
      .toEqual({ status: 'selected', selection: { kind: 'location', sourceId: 'giza-branch' } });
    const ambiguous = resolveShareSelection(sources, 'location', 'ابعت اللوكيشن');
    expect(ambiguous.status).toBe('ambiguous');
    if (ambiguous.status === 'ambiguous') expect(ambiguous.labels).toEqual(['فرع القاهرة', 'فرع الجيزة']);
  });

  it('resolves payloads only for enabled configured sources', () => {
    expect(resolveSharePayload(sources, { kind: 'location', sourceId: 'cairo-main' }))
      .toEqual({ location: cairo.location });
    expect(resolveSharePayload(sources, { kind: 'contact', sourceId: 'support-card' }))
      .toEqual({ contact: support.card });
    expect(resolveSharePayload(sources, { kind: 'location', sourceId: 'invented' })).toBeUndefined();
    expect(resolveSharePayload({ businessLocations: [{ ...cairo, enabled: false }] }, { kind: 'location', sourceId: 'cairo-main' }))
      .toBeUndefined();
    expect(resolveSharePayload(sources, { kind: 'contact', sourceId: 'cairo-main' })).toBeUndefined();
  });
});

describe('#622 model selection schema', () => {
  it('accepts id-only selections and rejects invented payloads', () => {
    expect(parseShareSelection({ kind: 'location', sourceId: 'cairo-main' }))
      .toEqual({ kind: 'location', sourceId: 'cairo-main' });
    expect(parseShareSelection({ kind: 'location', sourceId: 'cairo-main', latitude: 30.1, longitude: 31.2 })).toBeUndefined();
    expect(parseShareSelection({ kind: 'contact', sourceId: 'x', phones: [{ phone: '+20100' }] })).toBeUndefined();
    expect(parseShareSelection({ kind: 'location', latitude: 30 })).toBeUndefined();
    expect(parseShareSelection({ kind: 'gps', sourceId: 'x' })).toBeUndefined();
    expect(parseShareSelection('cairo-main')).toBeUndefined();
    expect(parseShareSelection(null)).toBeUndefined();
  });
});

describe('#622 inbound shareable parsing', () => {
  it('parses a Baileys location message into the typed payload', () => {
    const parsed = parseBaileysShareable({
      locationMessage: { degreesLatitude: 30.0444, degreesLongitude: 31.2357, name: 'Home', address: 'Cairo' },
    });
    expect(parsed).toEqual({ kind: 'location', location: { latitude: 30.0444, longitude: 31.2357, name: 'Home', address: 'Cairo' } });
    expect(parseBaileysShareable({ locationMessage: { degreesLatitude: 999, degreesLongitude: 0 } })).toEqual({ kind: 'location' });
    expect(parseBaileysShareable({ conversation: 'hi' })).toBeUndefined();
  });

  it('parses Baileys contact and contacts-array vCards', () => {
    const vcard = 'BEGIN:VCARD\nVERSION:3.0\nFN:Ahmed Samy\nTEL;type=CELL;waid=201112223334:+201112223334\nEMAIL:a@example.com\nORG:ACME\nEND:VCARD';
    const single = parseBaileysShareable({ contactMessage: { displayName: 'Ahmed Samy', vcard } });
    expect(single?.kind).toBe('contact');
    if (single?.kind === 'contact') {
      expect(single.contacts[0]?.displayName).toBe('Ahmed Samy');
      expect(single.contacts[0]?.phones[0]).toEqual({ phone: '+201112223334', waId: '201112223334', type: 'CELL' });
      expect(single.contacts[0]?.emails).toEqual(['a@example.com']);
      expect(single.contacts[0]?.organization).toBe('ACME');
    }
    const array = parseBaileysShareable({
      contactsArrayMessage: { contacts: [{ displayName: 'Ahmed Samy', vcard }, { displayName: 'Mona', vcard: 'BEGIN:VCARD\nFN:Mona\nTEL:+201009998887\nEND:VCARD' }] },
    });
    expect(array?.kind).toBe('contact');
    if (array?.kind === 'contact') expect(array.contacts).toHaveLength(2);
    expect(parseBaileysShareable({ contactMessage: { displayName: 'X', vcard: 'garbage' } })).toEqual({ kind: 'contact', contacts: [], droppedCount: 1 });
  });

  it('parses vCards linearly with folded lines and bounded size', () => {
    const folded = 'BEGIN:VCARD\r\nFN:Ahmed\r\n Samy\r\nTEL;waid=201112223334:+20 111 222 3334\r\nEND:VCARD';
    expect(parseVCard(folded)?.displayName).toBe('AhmedSamy');
    expect(parseVCard('x'.repeat(20_000))).toBeUndefined();
    expect(parseVCard('BEGIN:VCARD\nFN:NoPhone\nEND:VCARD')).toBeUndefined();
  });

  it('parses Meta location and contacts webhook shapes', () => {
    expect(parseMetaShareable('location', { location: { latitude: 30.0444, longitude: 31.2357, name: 'Home', address: 'Cairo' } }))
      .toEqual({ kind: 'location', location: { latitude: 30.0444, longitude: 31.2357, name: 'Home', address: 'Cairo' } });
    const contacts = parseMetaShareable('contacts', {
      contacts: [{
        name: { formatted_name: 'Ahmed Samy', first_name: 'Ahmed', last_name: 'Samy' },
        phones: [{ phone: '+201112223334', wa_id: '201112223334', type: 'CELL' }],
        emails: [{ email: 'a@example.com' }],
        org: { company: 'ACME', title: 'Sales' },
      }],
    });
    expect(contacts?.kind).toBe('contact');
    if (contacts?.kind === 'contact') {
      expect(contacts.contacts[0]).toMatchObject({ displayName: 'Ahmed Samy', organization: 'ACME', title: 'Sales' });
    }
    expect(parseMetaShareable('text', { text: { body: 'hi' } })).toBeUndefined();
    expect(parseMetaShareable('location', { location: { latitude: 'x', longitude: 1 } })).toEqual({ kind: 'location' });
  });
});
