import { describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

describe('rejecting a draft that already went out', () => {
  it('keeps an approved or sent draft as it is and rejects only a pending one', async () => {
    const { ModeratorAgent } = await import('../src/ai/moderator-agent');
    const { createApiServer } = await import('../src/server/api');
    const { SSEBroadcaster } = await import('../src/server/sse');
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const moderator = new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('no model in test'); } }), store);
    const app = createApiServer({ memoryStore: store, moderatorAgent: moderator, sse: new SSEBroadcaster() });
    const save = (id: string, status: 'pending' | 'approved' | 'sent') => store.saveDraft({
      id, chatId: '201000000077@s.whatsapp.net', incomingMessageId: `m_${id}`, incomingText: 'hi',
      proposedReply: 'reply', reasoning: 'r', confidence: 1, status, createdAt: Date.now(),
    });
    save('draft_sent', 'sent');
    save('draft_approved', 'approved');
    save('draft_pending', 'pending');
    for (const id of ['draft_sent', 'draft_approved']) {
      const response = await app.request(`/api/drafts/${id}/reject`, { method: 'POST' });
      expect(response.status).toBe(409);
    }
    expect(store.getDraft('draft_sent')?.status).toBe('sent');
    expect(store.getDraft('draft_approved')?.status).toBe('approved');
    const pending = await app.request('/api/drafts/draft_pending/reject', { method: 'POST' });
    expect(pending.status).toBe(200);
    expect(store.getDraft('draft_pending')?.status).toBe('rejected');
  });
});
