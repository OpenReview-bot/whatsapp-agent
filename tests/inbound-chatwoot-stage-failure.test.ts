import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInboundMessageHandler, type InboundMessageHandlerDeps } from '../src/agent/inbound-message-handler';
import { GroupChimeInGate } from '../src/agent/group-chime-in-gate';
import { MemoryStore } from '../src/domain/memory-store';
import type { CatalogEmission } from '../src/domain/event-catalog';
import type { ChatMessage } from '../src/domain/types';
import { SSEBroadcaster } from '../src/server/sse';

// #826 review: the Chatwoot mirror is staged after the message and its job are committed. A failed
// staging write must not skip the message's catalog emissions or its reply job.

const CHAT = '201001234567@s.whatsapp.net';
const dirs: string[] = [];
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(stage: InboundMessageHandlerDeps['chatwootBridge']) {
  const dir = mkdtempSync(join(tmpdir(), 'inbound-stage-'));
  dirs.push(dir);
  const memoryStore = new MemoryStore({ dataDir: dir });
  stores.push(memoryStore);
  const emitted: CatalogEmission['event'][] = [];
  const pushed: ChatMessage[] = [];
  const handler = createInboundMessageHandler({
    transportMode: 'baileys',
    brandId: undefined,
    sse: new SSEBroadcaster(),
    memoryStore,
    emitCatalog: (emission) => { emitted.push(emission.event); },
    recipientDirectory: undefined,
    moderatorAgent: { isPersonaConfigured: () => false, getPersona: () => { throw new Error('not used for direct chats'); } },
    deferredServices: {},
    newContactChats: new Set<string>(),
    burstAccumulator: { push: (msg) => { pushed.push(msg); return true; } },
    shadowIngress: undefined,
    groupGate: new GroupChimeInGate(),
    transportHealth: memoryStore.getTransportHealthStore(),
    correctionSideEffects: () => {},
    proactiveScheduler: undefined,
    whatsappClient: undefined,
    inboundOwner: 'test-owner',
    recordAttribution: () => {},
    chatwootBridge: stage,
  });
  return { handler, emitted, pushed, memoryStore };
}

const failingBridge: InboundMessageHandlerDeps['chatwootBridge'] = {
  stageInboundLocation: () => { throw new Error('outbox write failed'); },
  stageInboundMedia: () => { throw new Error('outbox write failed'); },
  stageInboundContactCards: () => { throw new Error('outbox write failed'); },
  stageLiveLocationUpdate: () => { throw new Error('outbox write failed'); },
};

function locationPin(id: string): ChatMessage {
  return {
    id, chatId: CHAT, sender: CHAT, text: 'موقعي', timestamp: Date.now(), isFromMe: false, type: 'location',
    location: { latitude: 30.0444, longitude: 31.2357, name: 'Tahrir' },
  };
}

describe('inbound handler with a failing Chatwoot mirror', () => {
  it('still emits the catalog events and queues the reply when location staging throws', async () => {
    const { handler, emitted, pushed, memoryStore } = setup(failingBridge);
    await handler(locationPin('pin-1'), { historical: false });
    expect(emitted).toContain('message.received');
    expect(emitted).toContain('contact.created');
    expect(pushed.map((msg) => msg.id)).toEqual(['pin-1']);
    expect(memoryStore.getMessage(CHAT, 'pin-1')?.location?.name).toBe('Tahrir');
  });

  it('still emits when media staging throws', async () => {
    const { handler, emitted, pushed } = setup(failingBridge);
    await handler({
      id: 'img-1', chatId: CHAT, sender: CHAT, text: 'صورة', timestamp: Date.now(), isFromMe: false, type: 'image',
      mediaBuffer: Buffer.from([1, 2, 3]), mediaMimeType: 'image/jpeg',
    }, { historical: false });
    expect(emitted).toContain('message.received');
    expect(pushed.map((msg) => msg.id)).toEqual(['img-1']);
  });
});
