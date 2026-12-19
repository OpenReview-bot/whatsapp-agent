import { afterEach, describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { parseMetaWebhookEvents } from '../src/transport/meta-cloud-api';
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
