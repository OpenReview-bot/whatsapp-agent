import { describe, expect, it } from 'bun:test';
import { responseContracts } from '../src/api/response-contracts';

describe('#498 UI location/contact response contracts', () => {
  it('accepts a location send receipt with a typed message', () => {
    expect(responseContracts.sendLocationContact({
      success: true, state: 'accepted', intentId: 'i1', needsReconciliation: false,
      message: {
        id: 'm1', chatId: 'c1', sender: 'me', text: '[Location: Shop (30.0444, 31.2357)]',
        timestamp: 1, isFromMe: true, type: 'location',
        location: { latitude: 30.0444, longitude: 31.2357, name: 'Shop' },
      },
    })).toBe(true);
  });

  it('accepts a contact message in the chat list', () => {
    expect(responseContracts.chatMessages({
      messages: [{
        id: 'm2', chatId: 'c1', sender: 'me', text: '[Contact: Shop · +201001234567]',
        timestamp: 2, isFromMe: true, type: 'contact',
        contact: {
          displayName: 'Shop',
          phones: [{ phone: '+201001234567', waId: '201001234567', type: 'WORK' }],
          emails: ['hi@acme.example'],
        },
      }],
    })).toBe(true);
  });

  it('rejects malformed location/contact payloads on a message', () => {
    expect(responseContracts.chatMessages({
      messages: [{
        id: 'm3', chatId: 'c1', sender: 'me', text: 'x', timestamp: 3, isFromMe: true, type: 'location',
        location: { latitude: '30', longitude: 31 },
      }],
    })).toBe(false);
    expect(responseContracts.chatMessages({
      messages: [{
        id: 'm4', chatId: 'c1', sender: 'me', text: 'x', timestamp: 4, isFromMe: true, type: 'contact',
        contact: { displayName: 'Shop', phones: [{ phone: '+201001234567' }] },
      }],
    })).toBe(false);
  });
});
