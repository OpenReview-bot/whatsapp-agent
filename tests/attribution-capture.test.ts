import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createFableWhatsAppAgent } from '../src/index';
import { dataFilePath } from '../src/persistence/sqlite/data-files';
import { testDataDir } from './helpers/test-data-dir';
import { closeTestRuntime } from './helpers/close-test-runtime';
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
        platform: 'meta', clickId: 'clid-1', sourceId: '120210000000000000', capturedAt: 1000,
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
      attribution: { ctwaClid: 'clid-webhook', sourceId: '120210000000000000' },
    });
  });
});

test('repeated referrals do not add rows or preserve the URL query and creative text', () => {
  const s = store();
  try {
    const raw = { ...referral('dedupe-id'), source_url: 'https://fb.me/secret?phone=201112223333', body: 'private creative' };
    captureMetaReferral(s, { brandId: BRAND, chatId: CHAT, capturedAt: 1000 }, raw);
    captureMetaReferral(s, { brandId: BRAND, chatId: CHAT, capturedAt: 2000 }, raw);
    const touches = s.listTouches(BRAND, CHAT);
    expect(touches).toHaveLength(1);
    expect(touches[0]).toMatchObject({ clickId: 'dedupe-id', capturedAt: 1000 });
    expect(touches[0]?.sourceUrl).toBeUndefined();
    expect(JSON.stringify(touches)).not.toContain('private creative');
  } finally {
    s.close();
  }
});
test('first click means first observed, and expiry removes only touches past the retention boundary', () => {
  const s = store();
  try {
    const today = 1_800_000_000_000;
    const retention = 30 * 86_400_000;
    captureMetaReferral(s, { brandId: BRAND, chatId: CHAT, capturedAt: today - retention + 1 }, referral('first-seen'));
    captureMetaReferral(s, { brandId: BRAND, chatId: CHAT, capturedAt: today - retention - 1 }, referral('later-replayed'));
    expect(s.getOrigin(BRAND, CHAT)?.clickId).toBe('first-seen');
    expect(s.pruneExpired(today)).toBe(1);
    expect(s.listTouches(BRAND, CHAT).map(t => t.clickId)).toEqual(['first-seen']);
  } finally {
    s.close();
  }
});

test('real Meta ingress writes only recent authenticated click ids for the explicitly enabled brand', async () => {
  const config = {
    graphVersion: 'v24.0', phoneNumberId: '12345098765', businessAccountId: '23456789001',
    accessToken: ['fixture', 'access', 'test'].join('-'), appSecret: ['fixture', 'app', 'secret'].join('-'),
    webhookVerifyToken: ['fixture', 'verify', 'code'].join('-')
  };
  const dashboardToken = ['fixture', 'report', 'owner', 'verification'].join('-');
  const configured = testDataDir('attr-enabled');
  const disabled = testDataDir('attr-disabled');
  const enabledAgent = await createFableWhatsAppAgent({ dataDir: configured, autoConnect: false, transport: 'meta-cloud', dashboardToken,
    capabilityAutopilotBrandId: BRAND, metaAttributionBrandId: BRAND, metaCloud: { config } });
  const disabledAgent = await createFableWhatsAppAgent({ dataDir: disabled, autoConnect: false, transport: 'meta-cloud', dashboardToken,
    capabilityAutopilotBrandId: BRAND, metaAttributionBrandId: 'different-brand', metaCloud: { config } });
  const stamp = Math.floor(Date.now() / 1000);
  const msg = (id: string, clickId: string, timestamp = stamp) => ({
    from: '201112223333', id, timestamp: String(timestamp), type: 'text', text: { body: 'fixture inbound' },
    referral: { ...referral(clickId), source_url: 'https://example.invalid/?sensitive=private' }
  });
  const send = (agent: typeof enabledAgent, secret: string, messages: unknown[]) => {
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{
      id: config.businessAccountId, changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: config.phoneNumberId }, messages
      } }]
    }] });
    const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    return agent.app.request('/webhooks/meta', {
      method: 'POST', body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }
    });
  };
  try {
    expect((await send(disabledAgent, config.appSecret, [msg('wamid.disabled', 'disabled-id')])).status).toBe(200);
    expect((await send(enabledAgent, 'wrong', [msg('wamid.invalid', 'bad-id')])).status).toBe(401);
    expect((await send(enabledAgent, config.appSecret, [
      msg('wamid.fresh', 'verified-id'), msg('wamid.duplicate', 'verified-id'),
      msg('wamid.stale', 'stale-id', stamp - 86_401), msg('wamid.future', 'future-id', stamp + 60),
    ])).status).toBe(200);
    expect(existsSync(dataFilePath('attribution', disabled))).toBe(false);
    const path = `/api/sales/attribution/${BRAND}`;
    const headers = { authorization: `Bearer ${dashboardToken}` };
    expect((await disabledAgent.app.request(path, { headers })).status).toBe(404);
    expect((await enabledAgent.app.request(path)).status).toBe(401);
    expect((await enabledAgent.app.request('/api/sales/attribution/other', { headers })).status).toBe(404);
    const report = await enabledAgent.app.request(path, { headers });
    expect(report.status).toBe(200);
    expect(await report.json()).toMatchObject({ valueBasis: 'reported_deal_value_not_payments' });
  } finally {
    await closeTestRuntime(enabledAgent);
    await closeTestRuntime(disabledAgent);
  }
  const persisted = new AttributionStore({ dbPath: dataFilePath('attribution', configured) });
  try {
    expect(persisted.listTouches(BRAND, CHAT).map(t => t.clickId)).toEqual(['verified-id']);
    expect(persisted.getOrigin(BRAND, CHAT)?.sourceUrl).toBeUndefined();
  } finally {
    persisted.close();
  }
});

test('a new click cannot replace the earliest retained origin when the first row expires', () => {
  const s = store();
  try {
    const today = 1_800_000_000_000;
    const retention = 30 * 86_400_000;
    captureMetaReferral(s, { brandId: BRAND, chatId: CHAT, capturedAt: today - retention - 1 }, referral('expired'));
    captureMetaReferral(s, { brandId: BRAND, chatId: CHAT, capturedAt: today - 50 }, referral('retained'));
    expect(s.pruneExpired(today)).toBe(1);
    captureMetaReferral(s, { brandId: BRAND, chatId: CHAT, capturedAt: today }, referral('new-click'));
    expect(s.getOrigin(BRAND, CHAT)?.clickId).toBe('retained');
  } finally {
    s.close();
  }
});
