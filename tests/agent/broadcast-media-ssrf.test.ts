import { describe, expect, test } from 'bun:test';
import { BroadcastComposer } from '../../src/agent/broadcast-composer';
import { BroadcastOrchestrator } from '../../src/agent/broadcast-orchestrator';
import { MemoryStore } from '../../src/domain/memory-store';
import { MetaCloudApi } from '../../src/transport/meta-cloud-api';

const PUBLIC_V4 = '93.184.216.34';

function seedConnectedChat(store: MemoryStore, chatId: string, lastInboundAtMs: number) {
  store.saveChat({
    id: chatId,
    name: 'Customer',
    phoneNumber: chatId.replace(/@.*/, ''),
    unreadCount: 0,
    lastMessage: 'Interested',
    lastTimestamp: lastInboundAtMs,
    isGroup: false,
    agentMode: 'autopilot',
  });
  store.addMessage({
    id: `msg-${chatId}-1`,
    chatId,
    sender: chatId,
    senderName: 'Customer',
    text: 'Interested',
    timestamp: lastInboundAtMs,
    isFromMe: false,
    type: 'text',
  });
}

function baileysOrchestrator(overrides: {
  mediaFetchImpl?: typeof fetch;
  mediaLookupImpl?: (host: string) => Promise<string[]>;
  sent: Array<{ chatId: string; bytes: number }>;
}) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  const now = Date.now();
  seedConnectedChat(memoryStore, '201001112233@s.whatsapp.net', now - 1000);
  const orchestrator = new BroadcastOrchestrator({
    store: memoryStore.getBroadcastStore(),
    memoryStore,
    composer: new BroadcastComposer({ brandName: 'Fable' }),
    whatsappClient: {
      getState: () => ({ state: 'connected', updatedAt: Date.now() }),
      sendMessage: async () => ({ messageId: 'wa-text-1' }),
      sendVoiceNote: async () => ({ messageId: 'wa-voice-1' }),
      sendRichMedia: async (chatId, media) => {
        overrides.sent.push({ chatId, bytes: media.buffer.byteLength });
        return { messageId: 'wa-media-1' };
      },
    },
    defaultTransport: 'baileys',
    sleep: async () => {},
    mediaFetchImpl: overrides.mediaFetchImpl,
    mediaLookupImpl: overrides.mediaLookupImpl,
    mediaAllowPrivate: false,
  });
  return { memoryStore, orchestrator };
}

async function dispatchImage(orchestrator: BroadcastOrchestrator, mediaUrl: string) {
  const created = await orchestrator.createCampaign({
    name: 'Promo',
    goal: 'Offer',
    approvalMode: 'autonomous',
    richContent: { kind: 'image', messageGoal: 'Offer', mediaUrl, mimeType: 'image/png' },
    pacing: { minDelayMs: 0, maxDelayMs: 0 },
  });
  await orchestrator.startDispatchInBackground(created.campaign.id);
  return created;
}

describe('broadcast media SSRF guard (#412 max pass)', () => {
  test('fetches public media through the guard and sends the bytes', async () => {
    const sent: Array<{ chatId: string; bytes: number }> = [];
    let fetchCalls = 0;
    const { memoryStore, orchestrator } = baileysOrchestrator({
      sent,
      mediaFetchImpl: async () => {
        fetchCalls += 1;
        return new Response('fake-png-bytes', { status: 200 });
      },
      mediaLookupImpl: async () => [PUBLIC_V4],
    });
    await dispatchImage(orchestrator, 'https://media.example.com/img.png');
    expect(fetchCalls).toBe(1);
    expect(sent).toEqual([{ chatId: '201001112233@s.whatsapp.net', bytes: 14 }]);
    memoryStore.close();
  });

  test('createCampaign rejects private-literal and credentialed media URLs', async () => {
    const sent: Array<{ chatId: string; bytes: number }> = [];
    const { memoryStore, orchestrator } = baileysOrchestrator({ sent });
    for (const mediaUrl of [
      'https://169.254.169.254/latest/meta-data',
      'https://[::ffff:7f00:1]/img.png',
      'https://user:pass@media.example.com/img.png',
      'http://media.example.com/img.png',
    ]) {
      expect(dispatchImage(orchestrator, mediaUrl)).rejects.toThrow(/media/i);
    }
    expect(sent.length).toBe(0);
    memoryStore.close();
  });

  test('media URL resolving to a private address is never fetched', async () => {
    const sent: Array<{ chatId: string; bytes: number }> = [];
    let fetchCalls = 0;
    const { memoryStore, orchestrator } = baileysOrchestrator({
      sent,
      mediaFetchImpl: async () => {
        fetchCalls += 1;
        return new Response('x', { status: 200 });
      },
      mediaLookupImpl: async () => ['169.254.169.254'],
    });
    const created = await dispatchImage(orchestrator, 'https://media.example.com/img.png');
    expect(fetchCalls).toBe(0);
    expect(sent.length).toBe(0);
    const stats = memoryStore.getBroadcastStore().getCampaignStats(created.campaign.id);
    expect(stats.sent).toBe(0);
    memoryStore.close();
  });

  test('media redirect to a private host is blocked hop-by-hop', async () => {
    const sent: Array<{ chatId: string; bytes: number }> = [];
    const urls: string[] = [];
    const { memoryStore, orchestrator } = baileysOrchestrator({
      sent,
      mediaFetchImpl: async (url) => {
        urls.push(url instanceof Request ? url.url : url.toString());
        return new Response(null, { status: 302, headers: { Location: 'https://169.254.169.254/img.png' } });
      },
      mediaLookupImpl: async () => [PUBLIC_V4],
    });
    await dispatchImage(orchestrator, 'https://media.example.com/img.png');
    expect(urls).toEqual(['https://media.example.com/img.png']);
    expect(sent.length).toBe(0);
    memoryStore.close();
  });

  test('oversize media is aborted during transfer, not after full download', async () => {
    const sent: Array<{ chatId: string; bytes: number }> = [];
    let chunksPulled = 0;
    const { memoryStore, orchestrator } = baileysOrchestrator({
      sent,
      mediaFetchImpl: async () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksPulled += 1;
            if (chunksPulled > 40) {
              controller.close();
              return;
            }
            controller.enqueue(new Uint8Array(1024 * 1024));
          },
        });
        return new Response(stream, { status: 200 });
      },
      mediaLookupImpl: async () => [PUBLIC_V4],
    });
    await dispatchImage(orchestrator, 'https://media.example.com/big.png');
    expect(sent.length).toBe(0);
    expect(chunksPulled).toBeLessThan(40);
    memoryStore.close();
  });

  test('Meta sendRichMedia rejects private/credentialed media links before any request', async () => {
    let fetched = false;
    const now = Date.now();
    const meta = new MetaCloudApi({
      config: {
        graphVersion: 'v21.0',
        phoneNumberId: '123456789',
        accessToken: ['meta', 'token', 'test'].join('-'),
        appSecret: ['app', 'secret', 'test'].join('-'),
        webhookVerifyToken: 'verify-token',
      },
      now: () => now,
      fetch: async () => {
        fetched = true;
        return new Response(JSON.stringify({ messages: [{ id: 'wamid.test_1' }] }), { status: 200 });
      },
    });
    for (const mediaUrl of [
      'https://127.0.0.1/img.png',
      'https://[::ffff:a9fe:a9fe]/img.png',
      'https://user:pass@media.example.com/img.png',
      'https://svc.internal/img.png',
    ]) {
      expect(
        meta.sendRichMedia({ to: '201001112233', kind: 'image', mediaUrl, lastInboundAtMs: now - 1000 }),
      ).rejects.toThrow();
    }
    expect(fetched).toBe(false);
    const ok = await meta.sendRichMedia({
      to: '201001112233',
      kind: 'image',
      mediaUrl: 'https://media.example.com/img.png',
      lastInboundAtMs: now - 1000,
    });
    expect(ok.messageId).toBe('wamid.test_1');
    expect(fetched).toBe(true);
  });

  test('Meta template header media links are validated too', async () => {
    let fetched = false;
    const now = Date.now();
    const meta = new MetaCloudApi({
      config: {
        graphVersion: 'v21.0',
        phoneNumberId: '123456789',
        accessToken: ['meta', 'token', 'test'].join('-'),
        appSecret: ['app', 'secret', 'test'].join('-'),
        webhookVerifyToken: 'verify-token',
      },
      now: () => now,
      fetch: async () => {
        fetched = true;
        return new Response(JSON.stringify({ messages: [{ id: 'wamid.test_1' }] }), { status: 200 });
      },
    });
    expect(
      meta.sendTemplate({
        to: '201001112233',
        template: {
          name: 'catalog_update',
          languageCode: 'en_US',
          components: [
            { type: 'header', parameters: [{ type: 'image', image: { link: 'https://169.254.169.254/img.png' } }] },
          ],
        },
        eligibility: { optedInAtMs: now - 1000, approvedTemplate: true },
      }),
    ).rejects.toThrow();
    expect(fetched).toBe(false);
  });
});
