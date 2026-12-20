import { afterEach, describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { parseMetaWebhookEvents } from '../src/transport/meta-cloud-api';
import { parseBaileysShareable, parseMetaShareable, parseVCard } from '../src/domain/shareable-sources';
import { validateLiveLocationPayload } from '../src/domain/location-contact-message';
import type { ChatMessage } from '../src/domain/types';

// #622 remainder 2: inbound location pins and contact cards parse into typed
// messages, persist with their payloads, and keep the outbound summary
// contract (no raw coordinates in logs or catalog events).
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const identity = { businessAccountId: '123456789012345', phoneNumberId: '109876543210987' };

function metaPayload(messages: unknown[]): unknown {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: identity.businessAccountId,
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: { phone_number_id: identity.phoneNumberId },
          messages,
        },
      }],
    }],
  };
}

describe('#622 Meta inbound shareables', () => {
  it('parses a location webhook into an inbound_shareable event', () => {
    const result = parseMetaWebhookEvents(metaPayload([{
      from: '201112223334', id: 'wamid.loc1', timestamp: '1766000000', type: 'location',
      location: { latitude: 30.0444, longitude: 31.2357, name: 'Home', address: 'Cairo' },
    }]), identity);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      kind: 'inbound_shareable', chatId: '201112223334@s.whatsapp.net',
      location: { latitude: 30.0444, longitude: 31.2357, name: 'Home', address: 'Cairo' },
    });
  });

  it('parses a contacts webhook into typed cards', () => {
    const result = parseMetaWebhookEvents(metaPayload([{
      from: '201112223334', id: 'wamid.card1', timestamp: '1766000000', type: 'contacts',
      contacts: [{
        name: { formatted_name: 'Ahmed Samy' },
        phones: [{ phone: '+201112223334', wa_id: '201112223334', type: 'CELL' }],
      }],
    }]), identity);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.events[0]).toMatchObject({ kind: 'inbound_shareable' });
    const event = result.events[0];
    if (event?.kind === 'inbound_shareable') {
      expect(event.contacts?.[0]?.displayName).toBe('Ahmed Samy');
      expect(event.contacts?.[0]?.phones[0]?.phone).toBe('+201112223334');
    }
  });

  it('keeps an invalid location as a shareable event without a payload', () => {
    const result = parseMetaWebhookEvents(metaPayload([{
      from: '201112223334', id: 'wamid.loc2', timestamp: '1766000000', type: 'location',
      location: { latitude: 999, longitude: 0 },
    }]), identity);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.events[0]?.kind).toBe('inbound_shareable');
    if (result.events[0]?.kind === 'inbound_shareable') expect(result.events[0].location).toBeUndefined();
  });
});

describe('#622 inbound shareable persistence', () => {
  it('round-trips location and contact payloads through the message store', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const chatId = '201112223334@s.whatsapp.net';
    const locationMessage: ChatMessage = {
      id: 'in-loc-1', chatId, sender: chatId, text: '[Location: Home — Cairo (30.0444, 31.2357)]',
      timestamp: 1766000000000, isFromMe: false, type: 'location',
      location: { latitude: 30.0444, longitude: 31.2357, name: 'Home', address: 'Cairo' },
    };
    const contactMessage: ChatMessage = {
      id: 'in-card-1', chatId, sender: chatId, text: '[Contact: Ahmed Samy · +201112223334]',
      timestamp: 1766000001000, isFromMe: false, type: 'contact',
      contact: { displayName: 'Ahmed Samy', phones: [{ phone: '+201112223334', waId: '201112223334' }] },
      sharedContacts: [
        { displayName: 'Ahmed Samy', phones: [{ phone: '+201112223334', waId: '201112223334' }] },
        { displayName: 'Mona', phones: [{ phone: '+201009998887', waId: '201009998887' }] },
      ],
    };
    memory.addMessage(locationMessage);
    memory.addMessage(contactMessage);
    const messages = memory.getMessages(chatId, 10);
    const storedLocation = messages.find((m) => m.id === 'in-loc-1');
    const storedContact = messages.find((m) => m.id === 'in-card-1');
    expect(storedLocation?.type).toBe('location');
    expect(storedLocation?.location).toEqual({ latitude: 30.0444, longitude: 31.2357, name: 'Home', address: 'Cairo' });
    expect(storedContact?.contact?.displayName).toBe('Ahmed Samy');
    expect(storedContact?.sharedContacts).toHaveLength(2);
  });

  it('drops a stored payload that no longer validates instead of surfacing it', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const chatId = '201112223334@s.whatsapp.net';
    memory.addMessage({
      id: 'in-loc-bad', chatId, sender: chatId, text: '📍 [موقع]',
      timestamp: 1766000000000, isFromMe: false, type: 'location',
      location: { latitude: 999, longitude: 0 },
    });
    const stored = memory.getMessages(chatId, 10).find((m) => m.id === 'in-loc-bad');
    expect(stored?.location).toBeUndefined();
    expect(stored?.type).toBe('location');
  });
});

const card = (lines: string[]) => ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD'].join('\r\n');

// #504 remainder: malformed vCards fail closed through the same parser the
// Chatwoot card mirror relies on — only validated fields ever surface.
describe('#504 inbound vCard parsing', () => {

  it('unescapes vCard text escapes instead of mirroring raw backslashes', () => {
    const parsed = parseVCard(card(['FN:Ahmed\\, Samy\\; Jr', 'TEL;TYPE=CELL;waid=201112223334:+201112223334']));
    expect(parsed?.displayName).toBe('Ahmed, Samy; Jr');
  });

  it('reads grouped properties and bare type params', () => {
    const parsed = parseVCard(card(['FN:Mona', 'item1.TEL;CELL:+201009998887']));
    expect(parsed?.phones[0]?.phone).toBe('+201009998887');
    expect(parsed?.phones[0]?.type).toBe('CELL');
  });

  it('accepts tel: URI phone values', () => {
    const parsed = parseVCard(card(['FN:Mona', 'TEL;VALUE=uri:tel:+201009998887']));
    expect(parsed?.phones[0]?.phone).toBe('+201009998887');
  });

  it('derives the display name from N when FN is absent', () => {
    const parsed = parseVCard(card(['N:Samy;Ahmed;;;', 'TEL:+201112223334']));
    expect(parsed?.displayName).toBe('Ahmed Samy');
  });

  it('unfolds folded lines', () => {
    const parsed = parseVCard(card(['FN:Ahmed Sa', ' my', 'TEL:+201112223334']));
    expect(parsed?.displayName).toBe('Ahmed Samy');
  });

  it('fails closed on a card without a phone or a name', () => {
    expect(parseVCard(card(['FN:No Phone']))).toBeUndefined();
    expect(parseVCard(card(['TEL:+201112223334']))).toBeUndefined();
    expect(parseVCard(card(['FN:Bad', 'TEL:12']))).toBeUndefined();
  });

  it('fails closed on oversized cards and drops unknown fields', () => {
    expect(parseVCard(card([`FN:${'x'.repeat(9000)}`, 'TEL:+201112223334']))).toBeUndefined();
    const parsed = parseVCard(card(['FN:Mona', 'TEL:+201009998887', 'BDAY:1990-01-01', 'NOTE:private note', 'PHOTO;ENCODING=b:AAAA']));
    expect(parsed?.displayName).toBe('Mona');
    expect(JSON.stringify(parsed)).not.toContain('1990-01-01');
    expect(JSON.stringify(parsed)).not.toContain('private note');
  });

  it('counts dropped cards in a contacts array instead of hiding them', () => {
    const shareable = parseBaileysShareable({
      contactsArrayMessage: {
        contacts: [
          { displayName: 'Mona', vcard: card(['FN:Mona', 'TEL:+201009998887']) },
          { displayName: 'Broken', vcard: card(['FN:Broken']) },
          { displayName: 'No vcard' },
        ],
      },
    });
    expect(shareable?.kind).toBe('contact');
    if (shareable?.kind === 'contact') {
      expect(shareable.contacts).toHaveLength(1);
      expect(shareable.droppedCount).toBe(2);
    }
  });

  it('counts dropped Meta contacts the same way', () => {
    const shareable = parseMetaShareable('contacts', {
      contacts: [
        { name: { formatted_name: 'Mona' }, phones: [{ phone: '+201009998887', wa_id: '201009998887' }] },
        { name: { formatted_name: 'Broken' }, phones: [{ phone: '12' }] },
      ],
    });
    expect(shareable?.kind).toBe('contact');
    if (shareable?.kind === 'contact') {
      expect(shareable.contacts).toHaveLength(1);
      expect(shareable.droppedCount).toBe(1);
    }
  });
});

// #504 remainder: Baileys live-location shares parse into sequenced
// updates; the store folds them into one updating pin per sender.
describe('#504 inbound live location', () => {
  it('parses a liveLocationMessage into a sequenced update', () => {
    const shareable = parseBaileysShareable({
      liveLocationMessage: {
        degreesLatitude: 30.0444, degreesLongitude: 31.2357,
        accuracyInMeters: 12, speedInMps: 3.5, caption: 'On my way',
        sequenceNumber: 7, timeOffset: 120,
      },
    }, { durationSeconds: 900 });
    expect(shareable?.kind).toBe('live-location');
    if (shareable?.kind === 'live-location') {
      expect(shareable.live).toMatchObject({
        latitude: 30.0444, longitude: 31.2357, sequenceNumber: 7,
        timeOffsetSeconds: 120, durationSeconds: 900, caption: 'On my way',
      });
      expect(shareable.live?.final).toBeUndefined();
    }
  });

  it('reads Long-shaped sequence numbers', () => {
    const shareable = parseBaileysShareable({
      liveLocationMessage: {
        degreesLatitude: 30, degreesLongitude: 31,
        sequenceNumber: { toNumber: () => 42 },
      },
    });
    if (shareable?.kind === 'live-location') expect(shareable.live?.sequenceNumber).toBe(42);
    else throw new Error('expected live-location shareable');
  });

  it('lets finalLiveLocation settle the share with its final position', () => {
    const shareable = parseBaileysShareable({
      liveLocationMessage: { degreesLatitude: 30, degreesLongitude: 31, sequenceNumber: 3 },
    }, { finalLiveLocation: { degreesLatitude: 30.5, degreesLongitude: 31.5, sequenceNumber: 4 } });
    if (shareable?.kind === 'live-location') {
      expect(shareable.live).toMatchObject({ latitude: 30.5, longitude: 31.5, sequenceNumber: 4, final: true });
    } else throw new Error('expected live-location shareable');
  });

  it('keeps invalid live coordinates as a shareable event without a payload', () => {
    const shareable = parseBaileysShareable({
      liveLocationMessage: { degreesLatitude: 999, degreesLongitude: 31, sequenceNumber: 1 },
    });
    expect(shareable?.kind).toBe('live-location');
    if (shareable?.kind === 'live-location') expect(shareable.live).toBeUndefined();
  });

  it('validates live payloads fail-closed at the domain boundary', () => {
    expect(validateLiveLocationPayload({
      latitude: 30, longitude: 31, sequenceNumber: 1, startedAt: 1000, updatedAt: 1000,
    }).ok).toBe(true);
    expect(validateLiveLocationPayload({
      latitude: 30, longitude: 31, sequenceNumber: -1, startedAt: 1000, updatedAt: 1000,
    }).ok).toBe(false);
    expect(validateLiveLocationPayload({
      latitude: 30, longitude: 31, sequenceNumber: 1.5, startedAt: 1000, updatedAt: 1000,
    }).ok).toBe(false);
    expect(validateLiveLocationPayload({
      latitude: 91, longitude: 31, sequenceNumber: 1, startedAt: 1000, updatedAt: 1000,
    }).ok).toBe(false);
  });

  it('folds updates into one anchor pin: start, update, stale, end, new session', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const chatId = '201112223334@s.whatsapp.net';
    const liveMsg = (id: string, seq: number, ts: number, over: Partial<ChatMessage> = {}): ChatMessage => ({
      id, chatId, sender: chatId, text: '[Live location shared]',
      timestamp: ts, isFromMe: false, type: 'live-location',
      liveLocation: {
        latitude: 30 + seq / 100, longitude: 31.2357, sequenceNumber: seq,
        durationSeconds: 900, startedAt: ts, updatedAt: ts,
      },
      ...over,
    });
    expect(memory.applyLiveLocationUpdate(liveMsg('live-1', 1, 1_000_000)).outcome).toBe('start');
    memory.addMessage(liveMsg('live-1', 1, 1_000_000));
    const updated = memory.applyLiveLocationUpdate(liveMsg('live-2', 2, 1_060_000));
    expect(updated.outcome).toBe('update');
    expect(updated.anchorId).toBe('live-1');
    expect(memory.applyLiveLocationUpdate(liveMsg('live-3', 2, 1_070_000)).outcome).toBe('stale');
    expect(memory.applyLiveLocationUpdate(liveMsg('live-4', 1, 1_080_000)).outcome).toBe('stale');
    const ended = memory.applyLiveLocationUpdate(liveMsg('live-5', 3, 1_120_000, {
      liveLocation: {
        latitude: 30.03, longitude: 31.2357, sequenceNumber: 3,
        durationSeconds: 900, startedAt: 1_120_000, updatedAt: 1_120_000, endedAt: 1_120_000,
      },
    }));
    expect(ended.outcome).toBe('end');
    const stored = memory.getMessages(chatId, 10).filter((m) => m.type === 'live-location');
    expect(stored).toHaveLength(1);
    expect(stored[0]?.liveLocation).toMatchObject({ sequenceNumber: 3, startedAt: 1_000_000, updatedAt: 1_120_000, endedAt: 1_120_000 });
    // A new share after the end starts a fresh anchor.
    expect(memory.applyLiveLocationUpdate(liveMsg('live-6', 1, 2_000_000)).outcome).toBe('start');
  });

  it('round-trips a live payload through the message store', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const chatId = '201112223334@s.whatsapp.net';
    memory.addMessage({
      id: 'live-rt', chatId, sender: chatId, text: '[Live location shared]',
      timestamp: 1_000_000, isFromMe: false, type: 'live-location',
      liveLocation: {
        latitude: 30.0444, longitude: 31.2357, sequenceNumber: 1, caption: 'On my way',
        accuracyInMeters: 12, durationSeconds: 900, startedAt: 1_000_000, updatedAt: 1_000_000,
      },
    });
    const stored = memory.getMessages(chatId, 10).find((m) => m.id === 'live-rt');
    expect(stored?.type).toBe('live-location');
    expect(stored?.liveLocation).toMatchObject({ latitude: 30.0444, caption: 'On my way', sequenceNumber: 1 });
  });
});
