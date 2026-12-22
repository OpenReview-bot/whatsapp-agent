import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { createMediaLimiter, MEDIA_LIMITS } from '../src/agent/media-bounds';
import {
  MetaCloudApi, MetaCloudMediaError, type MetaCloudApiConfig, type MetaCloudWebhookEvent
} from '../src/transport/meta-cloud-api';
import { metaInboundMediaMessage, type MetaInboundMediaEvent } from '../src/transport/meta-inbound-media';
import { createFableWhatsAppAgent } from '../src/index';
import { closeTestRuntime } from './helpers/close-test-runtime';

// #259 (WA-AUDIT-18): Meta Cloud inbound media reaches the same pipeline as Baileys.
const phoneNumberId = '12345098765';
const recipient = '201112223333';
const chatId = `${recipient}@s.whatsapp.net`;
const config: MetaCloudApiConfig = {
  graphVersion: 'v24.0',
  phoneNumberId,
  businessAccountId: '98765432101',
  accessToken: ['test', 'cloud', 'access'].join('-'),
  appSecret: ['test', 'webhook', 'secret'].join('-'),
  webhookVerifyToken: ['test', 'verify', 'code'].join('-')
};
const lookupUrl = (mediaId: string) => `https://graph.facebook.com/${config.graphVersion}/${mediaId}`;
const cdnUrl = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1234567890';

function signedBody(messages: unknown[]): { body: string; signature: string } {
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      id: config.businessAccountId,
      changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, messages } }]
    }]
  });
  return { body, signature: 'sha256=' + createHmac('sha256', config.appSecret).update(body).digest('hex') };
}

function signedRequest(messages: unknown[]): Request {
  const { body, signature } = signedBody(messages);
  return new Request('https://local.example/webhooks/meta', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }, body
  });
}

function mediaError(reason: MetaCloudMediaError['reason']) {
  return (error: unknown) => error instanceof MetaCloudMediaError && error.reason === reason;
}

const failingGraph = async () => new Response('secret body', { status: 500 });

interface FakeCall { url: string; authorization: string | null }

function fakeGraph(bytes: Buffer, overrides: { url?: string; fileSize?: number; mimeType?: string } = {}) {
  const calls: FakeCall[] = [];
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    calls.push({ url, authorization: new Headers(init?.headers).get('authorization') });
    if (url.startsWith('https://graph.facebook.com/')) {
      return Response.json({
        url: overrides.url ?? cdnUrl,
        mime_type: overrides.mimeType ?? 'audio/ogg; codecs=opus',
        file_size: overrides.fileSize ?? bytes.length
      });
    }
    return new Response(new Uint8Array(bytes), { status: 200 });
  };
  return { calls, fetcher };
}

describe('Meta Cloud inbound media webhook (#259)', () => {
  test('a voice note becomes an inbound_media event with its media id', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = new MetaCloudApi({ config, onEvent: (event) => { events.push(event); } });
    const response = await transport.handleWebhookPost(signedRequest([{
      id: 'wamid.VOICE1', from: recipient, timestamp: '1785000000', type: 'audio',
      audio: { id: '1234567890', mime_type: 'audio/ogg; codecs=opus', voice: true }
    }]));
    expect(response.status).toBe(200);
    expect(events).toEqual([{
      kind: 'inbound_media', chatId, nativeMessageId: 'wamid.VOICE1', timestampMs: 1_785_000_000_000,
      media: { kind: 'audio', mediaId: '1234567890', mimeType: 'audio/ogg; codecs=opus', voice: true }
    }]);
  });

  test('image and document messages keep their caption and file name', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = new MetaCloudApi({ config, onEvent: (event) => { events.push(event); } });
    await transport.handleWebhookPost(signedRequest([
      { id: 'wamid.IMG1', from: recipient, timestamp: '1785000000', type: 'image',
        image: { id: '222', mime_type: 'image/jpeg', caption: 'السعر كام؟' } },
      { id: 'wamid.DOC1', from: recipient, timestamp: '1785000000', type: 'document',
        document: { id: '333', mime_type: 'application/pdf', filename: 'order.pdf' } }
    ]));
    expect(events.map((event) => event.kind === 'inbound_media' ? event.media : event)).toEqual([
      { kind: 'image', mediaId: '222', mimeType: 'image/jpeg', caption: 'السعر كام؟' },
      { kind: 'document', mediaId: '333', mimeType: 'application/pdf', fileName: 'order.pdf' }
    ]);
  });

  test('media without a numeric media id stays unsupported content', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = new MetaCloudApi({ config, onEvent: (event) => { events.push(event); } });
    await transport.handleWebhookPost(signedRequest([{
      id: 'wamid.BAD1', from: recipient, timestamp: '1785000000', type: 'audio', audio: { id: '../me' }
    }]));
    expect(events).toEqual([{ kind: 'unsupported_content', chatId, nativeMessageId: 'wamid.BAD1', messageType: 'audio' }]);
  });
});

describe('MetaCloudApi.downloadMedia (#259)', () => {
  test('looks up the CDN URL and downloads the bytes with the access token', async () => {
    const graph = fakeGraph(Buffer.from('OggS-voice'));
    const transport = new MetaCloudApi({ config, fetch: graph.fetcher });
    const media = await transport.downloadMedia('1234567890', 1024);
    expect(media.bytes.toString()).toBe('OggS-voice');
    expect(media.mimeType).toBe('audio/ogg; codecs=opus');
    expect(graph.calls.map((call) => call.url)).toEqual([lookupUrl('1234567890'), cdnUrl]);
    expect(graph.calls.every((call) => call.authorization === `Bearer ${config.accessToken}`)).toBe(true);
  });

  test('never sends the token to a URL outside Meta hosts', async () => {
    const graph = fakeGraph(Buffer.from('x'), { url: 'https://attacker.example/steal' });
    const transport = new MetaCloudApi({ config, fetch: graph.fetcher });
    await rejects(transport.downloadMedia('1234567890', 1024), mediaError('invalid'));
    expect(graph.calls).toHaveLength(1);
  });

  test('rejects media over the cap, by declared size or while streaming', async () => {
    const declared = fakeGraph(Buffer.alloc(10), { fileSize: 5000 });
    await rejects(new MetaCloudApi({ config, fetch: declared.fetcher }).downloadMedia('1', 1024), mediaError('too_large'));
    expect(declared.calls).toHaveLength(1);

    const streamed = fakeGraph(Buffer.alloc(2048), { fileSize: 100 });
    await rejects(new MetaCloudApi({ config, fetch: streamed.fetcher }).downloadMedia('1', 1024), mediaError('too_large'));
  });

  test('error messages carry no URL or token', async () => {
    const error = await new MetaCloudApi({ config, fetch: failingGraph }).downloadMedia('1', 1024).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MetaCloudMediaError);
    const text = error instanceof Error ? error.message : '';
    expect(text).not.toContain(config.accessToken);
    expect(text).not.toContain('secret body');
    expect(text).not.toContain('graph.facebook.com');
  });
});

describe('metaInboundMediaMessage (#259)', () => {
  const voice: MetaInboundMediaEvent = {
    chatId, nativeMessageId: 'wamid.VOICE2', timestampMs: 1_785_000_000_000,
    media: { kind: 'audio', mediaId: '1234567890', mimeType: 'audio/ogg; codecs=opus', voice: true }
  };

  test('a downloaded voice note is transcribed like on Baileys', async () => {
    let transcribedMime = '';
    const result = await metaInboundMediaMessage(voice, {
      download: async (_id, cap) => {
        expect(cap).toBe(MEDIA_LIMITS.maxAudioBytes);
        return { bytes: Buffer.from('OggS') };
      },
      transcriber: { transcribeAudio: async (_audio, mimeType) => { transcribedMime = mimeType ?? ''; return { transcription: 'عايز أحجز' }; } },
      limiter: createMediaLimiter({ maxConcurrent: 1 })
    });
    expect(result.audio).toBe('transcribed');
    expect(transcribedMime).toBe('audio/ogg; codecs=opus');
    expect(result.message).toMatchObject({
      id: 'wamid.VOICE2', chatId, type: 'audio', isFromMe: false,
      text: '🎵 [صوتي: عايز أحجز]', transcription: 'عايز أحجز'
    });
  });

  test('an oversized voice note keeps the size label and no buffer', async () => {
    const result = await metaInboundMediaMessage(voice, {
      download: async () => { throw new MetaCloudMediaError('too big', 'too_large'); }
    });
    expect(result.audio).toBe('too_large');
    expect(result.message.text).toBe('🎵 [رسالة صوتية - الحجم يتجاوز 16 ميجابايت]');
    expect(result.message.mediaBuffer).toBeUndefined();
  });

  test('a webhook retry for a stored message does not download again', async () => {
    let downloads = 0;
    const result = await metaInboundMediaMessage(voice, {
      download: async () => { downloads += 1; return { bytes: Buffer.from('x') }; },
      alreadyStored: true
    });
    expect(downloads).toBe(0);
    expect(result.audio).toBe('skipped_duplicate');
  });

  test('images carry their caption without a download', async () => {
    const result = await metaInboundMediaMessage({
      ...voice, nativeMessageId: 'wamid.IMG2', media: { kind: 'image', mediaId: '9', caption: 'ده المنتج' }
    }, { download: async () => { throw new Error('should not download'); } });
    expect(result.audio).toBeUndefined();
    expect(result.message).toMatchObject({ type: 'image', text: '📷 ده المنتج' });
  });

  test('#504: with capture on, image bytes download with descriptor; failure keeps the caption', async () => {
    const image: MetaInboundMediaEvent = {
      ...voice, nativeMessageId: 'wamid.IMG3',
      media: { kind: 'image', mediaId: '10', caption: 'صورة المنتج', mimeType: 'image/jpeg' },
    };
    const captured = await metaInboundMediaMessage(image, {
      captureMedia: true,
      download: async (_id, cap) => {
        expect(cap).toBe(MEDIA_LIMITS.maxAudioBytes);
        return { bytes: Buffer.from([255, 216, 255]), mimeType: 'image/jpeg' };
      },
    });
    expect(captured.message.mediaBuffer?.byteLength).toBe(3);
    expect(captured.message.mediaMimeType).toBe('image/jpeg');
    expect(captured.message.mediaFileName).toBe('image');

    const failed = await metaInboundMediaMessage(image, {
      captureMedia: true,
      download: async () => { throw new Error('cdn down'); },
    });
    expect(failed.message.mediaBuffer).toBeUndefined();
    expect(failed.message.text).toBe('📷 صورة المنتج');
  });
});

describe('Meta runtime stores inbound voice notes (#259)', () => {
  // The media lookup fails here on purpose: a downloaded voice note would go on to the real
  // transcriber, and a unit test must not depend on model credentials or the network.
  test('a signed voice-note webhook asks Meta for the media, then stores the message as audio and queues a reply', async () => {
    const lookups: string[] = [];
    const graph = {
      calls: lookups,
      fetcher: async (input: string | URL | Request) => {
        lookups.push(input instanceof Request ? input.url : input.toString());
        return new Response('not found', { status: 404 });
      }
    };
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:',
      autoConnect: false,
      capabilityAutopilotBrandId: 'store',
      transport: 'meta-cloud',
      metaCloud: { config, fetch: graph.fetcher }
    });
    try {
      const { body, signature } = signedBody([{
        id: 'wamid.RUNTIMEVOICE', from: recipient, timestamp: String(Math.floor(Date.now() / 1000)), type: 'audio',
        audio: { id: '5550001', mime_type: 'audio/ogg; codecs=opus', voice: true }
      }]);
      const response = await agent.app.request('/webhooks/meta', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }, body
      });
      expect(response.status).toBe(200);
      const stored = agent.memoryStore.getMessage(chatId, 'wamid.RUNTIMEVOICE');
      expect(stored?.type).toBe('audio');
      expect(stored?.text).toBe('🎵 [رسالة صوتية]');
      // #413: the background phone-health poller also calls Graph at startup;
      // the media lookup for this voice note must be among the calls.
      expect(graph.calls.filter((url) => url === lookupUrl('5550001'))).toEqual([lookupUrl('5550001')]);
      expect(agent.burstAccumulator.hasPending(chatId)).toBe(true);
    } finally {
      await closeTestRuntime(agent);
    }
  });
});
