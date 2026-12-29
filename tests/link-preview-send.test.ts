import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WAMessage } from '@whiskeysockets/baileys';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { SendIntentInput } from '../src/domain/send-ledger';
import { isRecord } from '../src/domain/sqlite-values';
import { MetaCloudApi } from '../src/transport/meta-cloud-api';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import type { LinkPreviewOutcome } from '../src/agent/link-preview';

// #503: the preview attaches at send-intent dispatch so every outbound text
// surface (autopilot bubbles, UI sends, approved drafts, interactive
// fallbacks) shares it, and a preview failure degrades to a plain text send.

const stores: MemoryStore[] = [];
const makeStore = () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  return memory;
};
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const input = (overrides: Partial<SendIntentInput> = {}): SendIntentInput => ({
  sourceKind: 'ui',
  sourceId: 'mutation-lp-1',
  sourceRevision: 1,
  actionKind: 'text',
  chatId: '201111111111@s.whatsapp.net',
  text: 'شوف العرض https://shop.example.com/sale',
  policyRevision: 1,
  ...overrides,
});

const ATTACHED: LinkPreviewOutcome = {
  kind: 'attached',
  preview: {
    matchedText: 'https://shop.example.com/sale',
    canonicalUrl: 'https://shop.example.com/sale',
    title: 'Spring Sale',
    description: 'Up to 40% off',
  },
};

interface CapturedSendOptions {
  linkPreview?: unknown;
  previewUrl?: unknown;
}

describe('send-intent link preview attach (#503)', () => {
  it('passes the resolved preview to the transport', async () => {
    const seen: CapturedSendOptions[] = [];
    const service = new SendIntentService({
      memoryStore: makeStore(),
      sendText: async (_chatId, _text, options) => { seen.push({ ...options }); return { messageId: 'm-1' }; },
      prepareLinkPreview: async () => ATTACHED,
    });
    const result = await service.sendText(input());
    expect(result.intent.state).toBe('accepted');
    expect(seen[0]?.linkPreview).toEqual(ATTACHED.preview);
  });

  it('sends plain text when the preview is skipped or the resolver throws', async () => {
    for (const prepareLinkPreview of [
      async (): Promise<LinkPreviewOutcome> => ({ kind: 'skipped', reason: 'fetch_failed' }),
      async (): Promise<LinkPreviewOutcome> => { throw new Error('resolver exploded'); },
    ]) {
      const seen: CapturedSendOptions[] = [];
      const service = new SendIntentService({
        memoryStore: makeStore(),
        sendText: async (_chatId, _text, options) => { seen.push({ ...options }); return { messageId: 'm-2' }; },
        prepareLinkPreview,
      });
      const result = await service.sendText(input({ sourceId: `mutation-${Math.random()}` }));
      expect(result.intent.state).toBe('accepted');
      expect(seen[0]?.linkPreview).toBeNull();
    }
  });

  it('maps the Meta outcome to previewUrl for the Meta transport', async () => {
    const seen: CapturedSendOptions[] = [];
    const service = new SendIntentService({
      memoryStore: makeStore(),
      sendText: async (_chatId, _text, options) => { seen.push({ ...options }); return { messageId: 'm-3' }; },
      prepareLinkPreview: async () => ({ kind: 'meta_preview' }),
    });
    await service.sendText(input({ sourceId: 'mutation-meta' }));
    expect(seen[0]?.previewUrl).toBe(true);
    expect(seen[0]?.linkPreview).toBeNull();
  });

  it('does not resolve previews for non-text sends', async () => {
    let calls = 0;
    const memory = makeStore();
    // #962: a reaction must target a message the chat holds.
    memory.addMessage({ id: 'in-1', chatId: '201111111111@s.whatsapp.net', sender: '201111111111@s.whatsapp.net', text: 'hi', timestamp: 1, isFromMe: false, type: 'text' });
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'm-4' }),
      sendReaction: async () => ({ messageId: 'm-5' }),
      prepareLinkPreview: async () => { calls += 1; return ATTACHED; },
    });
    await service.sendReaction(input({
      sourceId: 'mutation-reaction', actionKind: 'reaction', text: '👍', replyToMessageId: 'in-1',
    }));
    expect(calls).toBe(0);
  });
});

type SocketSendContent = Parameters<WhatsAppSocketPort['sendMessage']>[1];

class RecordingSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'] = { creds: { registered: true } };
  readonly contents: SocketSendContent[] = [];
  async sendMessage(_jid: string, content: SocketSendContent): Promise<WAMessage> {
    this.contents.push(content);
    return { key: { id: 'out-lp-1' } };
  }
  async requestPairingCode(): Promise<string> { return 'code'; }
  async sendPresenceUpdate() {}
  async end() {}
}

function linkPreviewOf(content: SocketSendContent | undefined): unknown {
  if (!content || !('linkPreview' in content)) return undefined;
  return content.linkPreview;
}

async function startedSocket(resolveLinkPreview?: (text: string) => Promise<LinkPreviewOutcome>) {
  const sockets: RecordingSocket[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-lp-'));
  const creds = { registered: true };
  const client = new WhatsAppSocketClient({
    sessionDir,
    resolveLinkPreview,
    socketFactory: () => {
      const sock = new RecordingSocket();
      sockets.push(sock);
      return sock;
    },
    authStateFactory: async () => ({ state: { creds, keys: { get: async () => ({}) } }, saveCreds: async () => {} }),
    versionProvider: async () => ({ version: [2, 3000, 0] }),
    reconnectDelays: { baseMs: 5, maxMs: 20 },
  });
  await client.start();
  const sock = sockets[0];
  if (!sock) throw new Error('Expected socket');
  await sock.ev.emit('connection.update', { connection: 'open' });
  return { client, sock, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

describe('Baileys socket link preview (#503)', () => {
  it('attaches WAUrlInfo fields and always passes linkPreview explicitly', async () => {
    const { client, sock, cleanup } = await startedSocket(async () => ATTACHED);
    try {
      await client.sendMessage('201000000001@s.whatsapp.net', 'شوف https://shop.example.com/sale');
      expect(linkPreviewOf(sock.contents[0])).toEqual({
        'matched-text': 'https://shop.example.com/sale',
        'canonical-url': 'https://shop.example.com/sale',
        title: 'Spring Sale',
        description: 'Up to 40% off',
      });
    } finally { cleanup(); }
  });

  it('passes explicit null (never Baileys-side fetching) when no preview resolves', async () => {
    const { client, sock, cleanup } = await startedSocket(async () => ({ kind: 'skipped', reason: 'no_url' }));
    try {
      await client.sendMessage('201000000001@s.whatsapp.net', 'رسالة عادية');
      expect(linkPreviewOf(sock.contents[0])).toBeNull();
    } finally { cleanup(); }
  });

  it('still sends when the resolver throws', async () => {
    const { client, sock, cleanup } = await startedSocket(async () => { throw new Error('boom'); });
    try {
      const sent = await client.sendMessage('201000000001@s.whatsapp.net', 'https://shop.example.com/sale');
      expect(sent.messageId).toBe('out-lp-1');
      expect(linkPreviewOf(sock.contents[0])).toBeNull();
    } finally { cleanup(); }
  });
});

function metaClientWithCapture(captured: unknown[]) {
  const fetcher = async (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    captured.push(typeof init?.body === 'string' ? JSON.parse(init.body) : undefined);
    return Response.json({ messages: [{ id: 'wamid.1' }] }, { status: 200 });
  };
  return new MetaCloudApi({
    config: {
      graphVersion: 'v21.0', phoneNumberId: '1234567890',
      accessToken: 'token', appSecret: 'secret', webhookVerifyToken: 'verify',
    },
    fetch: Object.assign(fetcher, { preconnect: () => { throw new Error('Unexpected preconnect'); } }),
    now: () => 1_700_000_000_000,
  });
}

function previewUrlOf(payload: unknown): unknown {
  if (!isRecord(payload) || !isRecord(payload.text)) return undefined;
  return payload.text.preview_url;
}

describe('Meta link preview flag (#503)', () => {
  it('sets preview_url only when the caller resolved a Meta preview', async () => {
    const captured: unknown[] = [];
    const meta = metaClientWithCapture(captured);
    await meta.sendText({ to: '201000000001', text: 'https://shop.example.com/sale', lastInboundAtMs: 1_699_999_999_000, previewUrl: true });
    await meta.sendText({ to: '201000000001', text: 'plain', lastInboundAtMs: 1_699_999_999_000 });
    expect(previewUrlOf(captured[0])).toBe(true);
    expect(previewUrlOf(captured[1])).toBe(false);
  });
});
