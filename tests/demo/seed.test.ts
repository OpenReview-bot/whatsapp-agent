import { test, expect } from 'bun:test';
import { MemoryStore } from '../../src/domain/memory-store';
import { DEMO_CATALOG, seedDemoWorld } from '../../src/demo/seed';

test('seed world populates Arabic and English chats with pending drafts', () => {
  const store = new MemoryStore({ dataDir: ':memory:' });
  try {
    const counts = seedDemoWorld(store, 1_700_000_000_000);
    expect(counts.chats).toBeGreaterThanOrEqual(6);
    expect(counts.messages).toBeGreaterThanOrEqual(10);
    expect(counts.pendingDrafts).toBe(3);
    expect(counts.catalogItems).toBe(DEMO_CATALOG.length);

    const chats = store.listChats();
    expect(chats.length).toBeGreaterThanOrEqual(6);
    const drafts = store.getPendingDrafts();
    expect(drafts.length).toBe(3);
    expect(drafts.every((draft) => draft.status === 'pending')).toBe(true);
    const replies = drafts.map((draft) => draft.proposedReply).join('\n');
    expect(replies).toContain('هنأكد الطلب');
    expect(replies).toContain('Nasr City');
  } finally {
    store.close();
  }
});

test('seed numbers stay in the fictional 555-01xx range', () => {
  const store = new MemoryStore({ dataDir: ':memory:' });
  try {
    seedDemoWorld(store, 1_700_000_000_000);
    for (const chat of store.listChats()) {
      if (chat.id.endsWith('@s.whatsapp.net')) {
        expect(chat.id).toMatch(/^120255501\d\d@s\.whatsapp\.net$/);
      }
    }
  } finally {
    store.close();
  }
});
