import { describe, expect, it } from 'bun:test';
import { buildCardSource, buildLocationSource, mapsLink, shareSourceId } from '../src/lib/shareable-sources';
import { responseContracts } from '../src/api/response-contracts';

describe('#622 shareable source forms', () => {
  it('builds a location source with bounded coordinates', () => {
    const built = buildLocationSource(
      { label: 'Cairo branch', latitude: '30.0444', longitude: '31.2357', name: 'Shop', address: 'Cairo' },
      [],
    );
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.source.id).toBe('cairo-branch');
      expect(built.source.location).toEqual({ latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' });
    }
    expect(buildLocationSource({ label: 'X', latitude: '91', longitude: '0', name: '', address: '' }, []))
      .toEqual({ ok: false, error: 'latitude' });
    expect(buildLocationSource({ label: 'X', latitude: '0', longitude: '-181', name: '', address: '' }, []))
      .toEqual({ ok: false, error: 'longitude' });
    expect(buildLocationSource({ label: ' ', latitude: '0', longitude: '0', name: '', address: '' }, []))
      .toEqual({ ok: false, error: 'label' });
  });

  it('derives unique slug ids, including for Arabic labels', () => {
    expect(shareSourceId('فرع القاهرة', [])).toBe('source');
    expect(shareSourceId('Cairo', ['cairo'])).toBe('cairo-2');
    expect(shareSourceId('Cairo', ['cairo', 'cairo-2'])).toBe('cairo-3');
  });

  it('builds a card source and rejects bad phones', () => {
    const built = buildCardSource(
      { label: 'Support', displayName: 'Shop Support', phone: '+20 100 123 4567', organization: 'ACME', email: '' },
      [],
    );
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.source.card.phones).toEqual([{ phone: '+201001234567', waId: '201001234567' }]);
      expect(built.source.card.organization).toBe('ACME');
      expect(built.source.card.emails).toBeUndefined();
    }
    expect(buildCardSource({ label: 'S', displayName: 'X', phone: '123', organization: '', email: '' }, []))
      .toEqual({ ok: false, error: 'phone' });
  });

  it('builds a maps link from coordinates', () => {
    expect(mapsLink(30.0444, 31.2357)).toBe('https://www.google.com/maps?q=30.0444,31.2357');
  });
});

describe('#622 response contracts', () => {
  it('accepts persona shareable sources and rejects malformed ones', () => {
    const persona = {
      name: 'A', language: 'ar-EG', tone: 't', systemPrompt: 's', rules: [], model: 'm',
      temperature: 0.5, minConfidence: 0.5, simulateTypingDelay: true, minTypingDelayMs: 0, maxTypingDelayMs: 10,
      businessLocations: [{ id: 'cairo', label: 'Cairo', enabled: true, location: { latitude: 30, longitude: 31 } }],
      shareableContactCards: [{
        id: 'support', label: 'Support', enabled: true,
        card: { displayName: 'Support', phones: [{ phone: '+201001234567', waId: '201001234567' }] },
        sharedFields: ['name', 'phone'],
      }],
    };
    expect(responseContracts.persona({ persona, policy: { version: 1, defaultAction: 'reply', minConfidence: 0, rules: [] } })).toBe(true);
    expect(responseContracts.persona({
      persona: { ...persona, businessLocations: [{ id: 'x', label: 'X', enabled: 'yes', location: { latitude: 1, longitude: 2 } }] },
      policy: { version: 1, defaultAction: 'reply', minConfidence: 0, rules: [] },
    })).toBe(false);
  });

  it('accepts inbound shared contacts on messages and share audit rows', () => {
    expect(responseContracts.chatMessages({
      messages: [{
        id: 'm1', chatId: 'c', sender: 'c', text: '[Contact: A]', timestamp: 1, isFromMe: false, type: 'contact',
        contact: { displayName: 'A', phones: [{ phone: '+201001234567', waId: '201001234567' }] },
        sharedContacts: [
          { displayName: 'A', phones: [{ phone: '+201001234567', waId: '201001234567' }] },
          { displayName: 'B', phones: [{ phone: '+201009998887', waId: '201009998887' }] },
        ],
      }],
    })).toBe(true);
    expect(responseContracts.shareAudit({
      sends: [{ intentId: 'i1', kind: 'location', sourceId: 'cairo', chatId: 'c', state: 'accepted', createdAt: 1 }],
    })).toBe(true);
    expect(responseContracts.shareAudit({
      sends: [{ intentId: 'i1', kind: 'gps', sourceId: 'cairo', chatId: 'c', state: 'accepted', createdAt: 1 }],
    })).toBe(false);
  });
});
