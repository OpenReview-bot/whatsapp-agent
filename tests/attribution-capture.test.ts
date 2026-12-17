import { describe, expect, test } from 'bun:test';
import { AttributionStore, captureFunnelParams, captureMetaReferral, captureOrganic } from '../src/attribution';
import { parseMetaWebhookEvents } from '../src/transport/meta-cloud-api';

const BRAND = 'brand-1';
const CHAT = '201112223333@s.whatsapp.net';

function store(): AttributionStore {
  return new AttributionStore({ dbPath: ':memory:' });
}

function referral(ctwaClid: string, sourceId = '120210000000000000') {
  return {
    source_url: 'https://fb.me/abc',
    source_id: sourceId,
    source_type: 'ad',
    headline: 'خصم 20%',
    ctwa_clid: ctwaClid,
  };
}

describe('#463 attribution capture', () => {
  test('the first click id owns the origin and a later one is kept but never wins', () => {
    const s = store();
    try {
      const first = captureMetaReferral(s, { brandId: BRAND, chatId: CHAT, capturedAt: 1000 }, referral('clid-1'));
      expect(first).toEqual({ captured: true, claimedOrigin: true });
      const second = captureMetaReferral(s, { brandId: BRAND, chatId: CHAT, capturedAt: 2000 }, referral('clid-2'));
      expect(second).toEqual({ captured: true, claimedOrigin: false });
      expect(s.getOrigin(BRAND, CHAT)).toMatchObject({
        platform: 'meta', clickId: 'clid-1', sourceId: '120210000000000000', sourceUrl: 'https://fb.me/abc', capturedAt: 1000,
      });
      expect(s.listTouches(BRAND, CHAT).map((touch) => touch.clickId)).toEqual(['clid-1', 'clid-2']);
    } finally {
      s.close();
    }
  });

  test('an organic inbound does not hide the ad click that arrives after it', () => {
    const s = store();
    try {
      expect(captureOrganic(s, { brandId: BRAND, chatId: CHAT, capturedAt: 500 })).toEqual({ captured: true, claimedOrigin: false });
      expect(captureMetaReferral(s, { brandId: BRAND, chatId: CHAT, capturedAt: 900 }, referral('clid-late')))
        .toEqual({ captured: true, claimedOrigin: true });
      expect(s.getOrigin(BRAND, CHAT)).toMatchObject({ platform: 'meta', clickId: 'clid-late' });
    } finally {
      s.close();
    }
  });

  test('organic is stamped once per conversation, not once per message', () => {
    const s = store();
    try {
      captureOrganic(s, { brandId: BRAND, chatId: CHAT, capturedAt: 500 });
      expect(captureOrganic(s, { brandId: BRAND, chatId: CHAT, capturedAt: 700 })).toEqual({ captured: false, claimedOrigin: false });
      expect(s.listTouches(BRAND, CHAT)).toHaveLength(1);
      expect(s.getOrigin(BRAND, CHAT)).toMatchObject({ platform: 'organic' });
    } finally {
      s.close();
    }
  });

  test('a referral with no click id is ad creative, not proof of a click', () => {
    const s = store();
    try {
      expect(captureMetaReferral(s, { brandId: BRAND, chatId: CHAT }, { headline: 'خصم 20%' }))
        .toEqual({ captured: false, claimedOrigin: false });
      expect(captureMetaReferral(s, { brandId: BRAND, chatId: CHAT }, null))
        .toEqual({ captured: false, claimedOrigin: false });
      expect(s.listTouches(BRAND, CHAT)).toHaveLength(0);
    } finally {
      s.close();
    }
  });

  test('the stored proof hash matches the touch and fails once a field is altered', () => {
    const s = store();
    try {
      const { touch } = s.recordTouch({ brandId: BRAND, chatId: CHAT, platform: 'meta', clickId: 'clid-1', capturedAt: 1000 });
      expect(s.verifyProof(touch)).toBe(true);
      expect(s.verifyProof({ ...touch, clickId: 'clid-forged' })).toBe(false);
      expect(s.verifyProof({ ...touch, capturedAt: 1001 })).toBe(false);
    } finally {
      s.close();
    }
  });

  test('a funnel page click id maps to its platform, and organic when there is none', () => {
    const s = store();
    try {
      expect(captureFunnelParams(s, { brandId: BRAND, chatId: CHAT, capturedAt: 10 }, { gclid: 'g-1', utmCampaign: 'winter' }))
        .toEqual({ captured: true, claimedOrigin: true });
      expect(s.getOrigin(BRAND, CHAT)).toMatchObject({ platform: 'google', clickId: 'g-1', utmCampaign: 'winter' });
      expect(captureFunnelParams(s, { brandId: BRAND, chatId: 'other@s.whatsapp.net' }, { utmSource: 'instagram' }))
        .toEqual({ captured: true, claimedOrigin: false });
      expect(s.getOrigin(BRAND, 'other@s.whatsapp.net')).toMatchObject({ platform: 'organic', utmSource: 'instagram' });
    } finally {
      s.close();
    }
  });

  test('the Meta webhook parser carries the click-to-WhatsApp referral on the inbound event', () => {
    const parsed = parseMetaWebhookEvents({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'waba-123',
        changes: [{
          field: 'messages',
          value: {
            metadata: { phone_number_id: 'pn-1' },
            messages: [{
              from: '201112223333', id: 'wamid.HBgSMTIzNDU2Nzg5', timestamp: '1785000000', type: 'text',
              text: { body: 'عايز أعرف السعر' }, referral: referral('clid-webhook'),
            }],
          },
        }],
      }],
    }, { businessAccountId: 'waba-123', phoneNumberId: 'pn-1' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]).toMatchObject({
      kind: 'inbound_text',
      attribution: { ctwaClid: 'clid-webhook', sourceId: '120210000000000000', sourceUrl: 'https://fb.me/abc' },
    });
  });
});
