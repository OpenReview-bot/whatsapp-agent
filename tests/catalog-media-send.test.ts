import { afterEach, describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { SendIntentInput } from '../src/domain/send-ledger';

const stores: MemoryStore[] = [];
const makeStore = () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  return memory;
};

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const imageInput = (overrides: Partial<SendIntentInput> = {}): SendIntentInput => ({
  sourceKind: 'autopilot',
  sourceId: 'chat-1:msg-1:product-image-shoe1',
  sourceRevision: 1,
  actionKind: 'image',
  chatId: '201111111111@s.whatsapp.net',
  text: 'حذاء رياضي — 1000 EGP',
  mediaUrl: 'https://cdn.example.com/shoe.jpg',
  replyToMessageId: 'msg-1',
  policyRevision: 1,
  ...overrides,
});

describe('catalog product image sends (#464)', () => {
  it('dispatches one ledgered image send through the guarded prepare step', async () => {
    const memory = makeStore();
    memory.setChatMode(imageInput().chatId, 'autopilot');
    const sent: Array<{ bytes: number; caption?: string; mimetype?: string }> = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      prepareImage: async (url) => {
        expect(url).toBe('https://cdn.example.com/shoe.jpg');
        return { bytes: new Uint8Array([0xff, 0xd8, 0xff]), mimetype: 'image/jpeg' };
      },
      sendImage: async (_chatId, bytes, options) => {
        sent.push({ bytes: bytes.byteLength, caption: options?.caption, mimetype: options?.mimetype });
        return { messageId: 'img-1' };
      },
    });
    const result = await service.sendImage(imageInput());
    expect(result.intent.state).toBe('accepted');
    expect(result.intent.actionKind).toBe('image');
    expect(sent).toEqual([{ bytes: 3, caption: 'حذاء رياضي — 1000 EGP', mimetype: 'image/jpeg' }]);

    // Same source revision replays the durable intent instead of sending twice.
    const replay = await service.sendImage(imageInput());
    expect(replay.intent.id).toBe(result.intent.id);
    expect(sent).toHaveLength(1);
  });

  it('refuses image intents without a public https media URL', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      prepareImage: async () => ({ bytes: new Uint8Array([1]), mimetype: 'image/jpeg' }),
      sendImage: async () => ({ messageId: 'img-x' }),
    });

    expect(await service.sendImage(imageInput({ mediaUrl: undefined })).then(() => false, () => true)).toBe(true);

    expect(await service.sendImage(imageInput({ mediaUrl: 'http://cdn.example.com/x.jpg' })).then(() => false, () => true)).toBe(true);

    expect(await service.sendImage(imageInput({ mediaUrl: 'https://127.0.0.1/x.jpg' })).then(() => false, () => true)).toBe(true);
  });

  it('fails closed when no image transport is configured', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
    });

    expect(await service.sendImage(imageInput()).then(() => false, () => true)).toBe(true);
  });
});
