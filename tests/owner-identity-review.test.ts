import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { ContactIdentityDirectory } from '../src/identity/contact-directory';
import { registerOwnerIdentityReview } from '../src/server/owner-identity-review';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const brand = 'fixture-brand';
const foreignBrand = 'separate-brand';
const phone = '201000001234@s.whatsapp.net';
const local = '100000001234@lid';
const second = '100000001235@lid';
const stamp = 1700000000000;

function queue(directory: ContactIdentityDirectory, brandId: string, jid: string) {
  directory.observeAlias({ brandId, jid: phone });
  directory.observeAlias({ brandId, jid });
  return directory.queueReview({ brandId, firstJid: phone, secondJid: jid, reason: 'matching_display_name' });
}

test('pending identity review uses keyset pagination across ties without alias promotion', () => {
  const directory = new ContactIdentityDirectory({ now: () => stamp });
  try {
    const a = queue(directory, brand, local);
    const b = queue(directory, brand, second);
    queue(directory, foreignBrand, local);
    const first = directory.pendingReviewPage(brand, { limit: 1 });
    expect(first.reviews).toHaveLength(1);
    const [firstReview] = first.reviews;
    if (!first.next || !firstReview) throw new Error('Expected review and cursor for tied second item');
    expect(directory.dismissReview({ brandId: brand, reviewId: firstReview.id })).toBe(true);
    const next = directory.pendingReviewPage(brand, { limit: 1, after: first.next });
    expect(next.reviews).toHaveLength(1);
    expect(next.next).toBeNull();
    const [nextReview] = next.reviews;
    if (!nextReview) throw new Error('Expected tied second candidate');
    expect([firstReview.id, nextReview.id].toSorted()).toEqual([a.id, b.id].toSorted());
    expect(directory.resolve({ brandId: brand, jid: local })?.verified).toBe(false);
    expect(directory.resolve({ brandId: brand, jid: local })?.contactId)
      .not.toBe(directory.resolve({ brandId: brand, jid: phone })?.contactId);
    expect(() => directory.pendingReviewPage(brand, { limit: 1_000 })).toThrow();
  } finally {
    directory.close();
  }
});

test('dashboard preview is read-only, uncached and never trusts caller brand filters', async () => {
  const directory = new ContactIdentityDirectory({ now: () => stamp });
  try {
    queue(directory, brand, local);
    queue(directory, brand, second);
    const foreign = queue(directory, foreignBrand, local);
    const app = new Hono();
    registerOwnerIdentityReview(app, { brandId: brand, directory }, (c) => c.req.header('X-Role') === 'owner');
    const path = '/api/crm/identity-reviews';
    const options = { headers: { 'X-Role': 'owner' } };
    expect((await app.request(path)).status).toBe(403);
    expect((await app.request(path + '?brandId=' + foreignBrand, options)).status).toBe(400);
    expect((await app.request(path + '?limit=1&limit=10', options)).status).toBe(400);
    expect((await app.request(path + '?after=invalid', options)).status).toBe(400);
    expect((await app.request(path, { ...options, method: 'POST' })).status).toBe(404);
    const response = await app.request(path + '?limit=1', options);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const result: { reviews: Array<{ id: string; candidateOnly: boolean }>; nextCursor: string } = await response.json();
    expect(result.reviews).toHaveLength(1);
    expect(result.reviews[0]).toMatchObject({ candidateOnly: true });
    expect(JSON.stringify(result)).not.toContain(foreign.id);
    expect(JSON.stringify(result)).not.toContain(brand);
    const follow = await app.request(path + '?limit=1&after=' + encodeURIComponent(result.nextCursor), options);
    expect(await follow.json()).toMatchObject({ reviews: [{ candidateOnly: true }], nextCursor: null });
    expect(directory.listPendingReviews(brand)).toHaveLength(2);
  } finally {
    directory.close();
  }
});

test('main API mounts the preview only with a dashboard owner credential configured', async () => {
  const directory = new ContactIdentityDirectory();
  const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  try {
    queue(directory, brand, local);
    const token = ['local', 'identity', 'review', 'fixture', 'private'].join('-');
    const deps = {
      memoryStore,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'synthetic' })), memoryStore),
      sse: new SSEBroadcaster(),
      ownerIdentityReview: { brandId: brand, directory },
    };
    const path = '/api/crm/identity-reviews';
    expect((await createApiServer({ ...deps, dashboardToken: '' }).request(path)).status).toBe(404);
    const app = createApiServer({ ...deps, dashboardToken: token });
    expect((await app.request(path)).status).toBe(401);
    const owned = await app.request(path, { headers: { Authorization: `Bearer ${token}` } });
    expect(owned.status).toBe(200);
    expect(await owned.json()).toMatchObject({ reviews: [{ candidateOnly: true }], nextCursor: null });
  } finally {
    directory.close();
    memoryStore.close();
  }
});
