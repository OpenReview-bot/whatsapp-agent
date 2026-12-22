import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { MetaCloudApi, type MetaCloudApiConfig, type MetaCloudWebhookEvent } from '../src/transport/meta-cloud-api';
import { transportCapabilities, supportsFeature } from '../src/transport/capabilities';
import { capabilityMatrix, resolveRuntimeProfile } from '../src/runtime-profile';

const phoneNumberId = '12345098765';
const recipient = '201112223333';
const chatId = `${recipient}@s.whatsapp.net`;
const config: MetaCloudApiConfig = {
  graphVersion: 'v24.0',
  phoneNumberId,
  businessAccountId: 'waba-123',
  accessToken: ['test', 'cloud', 'access'].join('-'),
  appSecret: ['test', 'webhook', 'secret'].join('-'),
  webhookVerifyToken: ['test', 'verify', 'code'].join('-')
};
const fixedNow = 1_785_000_000_000;

function signedWebhook(value: unknown) {
  const body = JSON.stringify(value);
  const computed = 'sha256=' + createHmac('sha256', config.appSecret).update(body).digest('hex');
  return new Request('https://local.example/api/meta/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': computed },
    body
  });
}

function envelope(value: Record<string, unknown>) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'waba-123',
      changes: [{
        field: 'messages',
        value: { metadata: { phone_number_id: phoneNumberId }, ...value }
      }]
    }]
  };
}

function webhookClient(onEvent: (event: MetaCloudWebhookEvent) => void) {
  return new MetaCloudApi({ config, now: () => fixedNow, onEvent });
}

describe('WA-024 transport capability contract', () => {
  test('meta-cloud claims inbound media, reactions and voice notes but not groups; baileys claims all of them', () => {
    const meta = transportCapabilities('meta-cloud');
    // #259 part 2: reactions and voice notes are sent through the Cloud API.
    expect(supportsFeature(meta, 'reactions')).toBe(true);
    expect(supportsFeature(meta, 'voice-notes')).toBe(true);
    expect(supportsFeature(meta, 'group-messaging')).toBe(false);
    expect(supportsFeature(meta, 'interactive')).toBe(true);
    expect(supportsFeature(meta, 'inbound-media')).toBe(true);
    expect(supportsFeature(meta, 'text')).toBe(true);
    expect(supportsFeature(meta, 'receipts')).toBe(true);
    // #418: native interactive choices exist only on Meta Cloud.
    expect(supportsFeature(meta, 'interactive')).toBe(true);
    const baileys = transportCapabilities('baileys');
    expect(supportsFeature(baileys, 'interactive')).toBe(false);
    expect(supportsFeature(baileys, 'reactions')).toBe(true);
    expect(supportsFeature(baileys, 'voice-notes')).toBe(true);
    expect(supportsFeature(baileys, 'inbound-media')).toBe(true);
    expect(supportsFeature(baileys, 'interactive')).toBe(false);
  });

  test('#502: labels are a Baileys capability and honestly unsupported on Meta Cloud', () => {
    expect(supportsFeature(transportCapabilities('baileys'), 'labels')).toBe(true);
    const metaLabels = transportCapabilities('meta-cloud').find((row) => row.feature === 'labels');
    expect(metaLabels?.supported).toBe(false);
    expect(metaLabels?.reason).toMatch(/no WhatsApp label endpoints/);
    const profile = resolveRuntimeProfile('FULL');
    expect(capabilityMatrix(profile, 'baileys').find((r) => r.capability === 'feature:labels')?.enabled).toBe(true);
    expect(capabilityMatrix(profile, 'meta-cloud').find((r) => r.capability === 'feature:labels')?.enabled).toBe(false);
  });

  test('capability matrix surfaces transport feature rows with reasons', () => {
    const profile = resolveRuntimeProfile('FULL');
    const rows = capabilityMatrix(profile, 'meta-cloud');
    const groups = rows.find((r) => r.capability === 'feature:group-messaging');
    expect(groups?.enabled).toBe(false);
    expect(groups?.reason.length).toBeGreaterThan(0);
    const voice = rows.find((r) => r.capability === 'feature:voice-notes');
    expect(voice?.enabled).toBe(true);
    const baileysRows = capabilityMatrix(profile, 'baileys');
    expect(baileysRows.find((r) => r.capability === 'feature:reactions')?.enabled).toBe(true);
    expect(rows.find((r) => r.capability === 'feature:interactive')?.enabled).toBe(true);
    const baileysInteractive = baileysRows.find((r) => r.capability === 'feature:interactive');
    expect(baileysInteractive?.enabled).toBe(false);
    expect(baileysInteractive?.reason).toMatch(/numbered text/);
  });

  test('valid non-text meta messages surface an explicit unsupported_content event', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = webhookClient((event) => { events.push(event); });
    // #579: stickers are supported media now; contact cards parse as shareables
    // (#622), so an order message is the shape that stays unsupported.
    const payload = envelope({
      messages: [{
        id: 'wamid.HBgSORDER1', from: recipient, type: 'order',
        order: { catalog_id: '1234567890', product_items: [] }, timestamp: '1785000000'
      }, {
        id: 'wamid.HBgSSTICKER1', from: recipient, type: 'sticker',
        sticker: { id: '1234567890', mime_type: 'image/webp' }, timestamp: '1785000000'
      }]
    });
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({
      kind: 'unsupported_content', chatId, nativeMessageId: 'wamid.HBgSORDER1', messageType: 'order'
    });
    expect(events[1]).toMatchObject({
      kind: 'inbound_media', chatId, nativeMessageId: 'wamid.HBgSSTICKER1',
      media: { kind: 'sticker', mediaId: '1234567890' }
    });
  });

  test('#622: meta location pins surface as typed inbound_shareable events', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = webhookClient((event) => { events.push(event); });
    const payload = envelope({
      messages: [{
        id: 'wamid.HBgSLOCATION1', from: recipient, type: 'location',
        location: { latitude: 30.0444, longitude: 31.2357 }, timestamp: '1785000000'
      }]
    });
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(events).toEqual([{
      kind: 'inbound_shareable', chatId, nativeMessageId: 'wamid.HBgSLOCATION1', timestampMs: 1785000000000,
      location: { latitude: 30.0444, longitude: 31.2357 }
    }]);
  });

  test('#504 final: meta stickers are inbound media and reactions are reaction events', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = webhookClient((event) => { events.push(event); });
    const payload = envelope({
      messages: [
        {
          id: 'wamid.HBgSSTICKER1', from: recipient, type: 'sticker',
          sticker: { id: '1234567890', mime_type: 'image/webp' }, timestamp: '1785000000'
        },
        {
          id: 'wamid.HBgSREACT1', from: recipient, type: 'reaction',
          reaction: { message_id: 'wamid.HBgSTARGET1', emoji: '❤️' }, timestamp: '1785000001'
        },
      ]
    });
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ kind: 'inbound_media', media: { kind: 'sticker', mediaId: '1234567890' } });
    expect(events[1]).toMatchObject({ kind: 'inbound_reaction', targetMessageId: 'wamid.HBgSTARGET1', emoji: '❤️' });
  });

  test('structurally invalid meta messages are still dropped without an unsupported event', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = webhookClient((event) => { events.push(event); });
    const payload = envelope({
      messages: [{ id: 'not-a-valid-id', from: recipient, type: 'audio', timestamp: '1785000000' }]
    });
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(events).toHaveLength(0);
  });
});
