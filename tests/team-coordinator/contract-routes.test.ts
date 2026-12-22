import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { isRecord } from '../../src/domain/sqlite-values';
import { CeoExecutiveSettingsStore, type DelegationContract } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { registerCeoExecutiveSettingsRoutes } from '../../src/server/team-coordinator-executive-routes';
import type { CatalogEmission } from '../../src/domain/event-catalog';

const prefix = '/api/team-coordinator/v1/executive';
const CHAT = '201111104875@s.whatsapp.net';

const contract = (overrides: Partial<DelegationContract> = {}): DelegationContract => ({
  deliverable: 'final deck PDF in the shared folder',
  doneWhen: ['all 12 slides filled'],
  dueAt: 1_900_000,
  authority: 'decide_within_scope',
  scopeNotes: null,
  checkInEveryMinutes: null,
  verifier: 'ceo',
  criticality: 'normal',
  revision: 1,
  ...overrides,
});

const editBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  expectedRevision: 1,
  contract: {
    deliverable: 'final deck PDF in the shared folder',
    doneWhen: ['all 12 slides filled'],
    dueAt: 2_000_000,
    authority: 'decide_within_scope',
    scopeNotes: null,
    checkInEveryMinutes: 45,
    verifier: 'ceo',
    criticality: 'high',
    ...overrides,
  },
});

function setup() {
  const store = new CeoExecutiveSettingsStore(':memory:');
  const thread = store.upsertFollowUpThread({ chatId: CHAT, taskSummary: 'Q1 deck', ceoChatId: 'ceo@s.whatsapp.net' });
  if (!thread) throw new Error('thread missing');
  store.setDelegationContract(thread.id, contract(), 1_000);
  const events: CatalogEmission[] = [];
  const app = new Hono();
  registerCeoExecutiveSettingsRoutes(
    app,
    (c) => c.req.header('x-test-owner') === 'yes',
    store,
    undefined,
    (emission) => { events.push(emission); },
  );
  const req = (path: string, method = 'GET', body?: unknown) => app.request(prefix + path, {
    method,
    headers: { 'x-test-owner': 'yes', 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { store, app, req, events, threadId: thread.id };
}

test('PUT contract edits with optimistic concurrency and emits a metadata-only catalog event', async () => {
  const { store, req, events, threadId } = setup();
  try {
    const res = await req(`/followups/${encodeURIComponent(CHAT)}/contract`, 'PUT', editBody());
    expect(res.status).toBe(200);
    const raw: unknown = await res.json();
    if (!isRecord(raw) || !isRecord(raw.thread) || !isRecord(raw.thread.contract)) throw new Error('expected thread contract');
    expect(raw.thread.contract.revision).toBe(2);
    expect(raw.thread.contract.dueAt).toBe(2_000_000);
    expect(raw.thread.contract.checkInEveryMinutes).toBe(45);
    expect(store.getFollowUpThread(threadId)?.contract?.criticality).toBe('high');

    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe('executive.contract_updated');
    expect(events[0]?.data.revision).toBe(2);
    expect(events[0]?.data.previousRevision).toBe(1);
    expect(JSON.stringify(events[0])).not.toContain('final deck PDF');
  } finally {
    store.close();
  }
});

test('PUT contract refuses stale revisions, malformed bodies and unknown threads', async () => {
  const { store, app, req } = setup();
  try {
    expect((await req(`/followups/${encodeURIComponent(CHAT)}/contract`, 'PUT', editBody())).status).toBe(200);
    const stale = await req(`/followups/${encodeURIComponent(CHAT)}/contract`, 'PUT', editBody());
    expect(stale.status).toBe(409);
    const staleRaw: unknown = await stale.json();
    expect(isRecord(staleRaw) && staleRaw.currentRevision).toBe(2);

    const malformed = await req(`/followups/${encodeURIComponent(CHAT)}/contract`, 'PUT', {
      expectedRevision: 2, contract: { deliverable: '', doneWhen: [] },
    });
    expect(malformed.status).toBe(400);
    expect((await req(`/followups/${encodeURIComponent(CHAT)}/contract`, 'PUT', { contract: {} })).status).toBe(400);
    expect((await req(`/followups/${encodeURIComponent('missing@s.whatsapp.net')}/contract`, 'PUT', editBody())).status).toBe(404);
    expect((await app.request(`${prefix}/followups/${encodeURIComponent(CHAT)}/contract`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(editBody()),
    })).status).toBe(401);
    expect(store.getFollowUpThread(CHAT)?.contract?.revision).toBe(2);
  } finally {
    store.close();
  }
});

test('GET contract-history returns the audit trail newest first', async () => {
  const { store, req } = setup();
  try {
    await req(`/followups/${encodeURIComponent(CHAT)}/contract`, 'PUT', editBody());
    const res = await req(`/followups/${encodeURIComponent(CHAT)}/contract-history`);
    expect(res.status).toBe(200);
    const raw: unknown = await res.json();
    if (!isRecord(raw) || !Array.isArray(raw.history)) throw new Error('expected history');
    expect(raw.history.length).toBeGreaterThanOrEqual(2);
    const [latest] = raw.history;
    if (!isRecord(latest)) throw new Error('expected audit entry');
    expect(latest.revision).toBe(2);
    expect(latest.previousRevision).toBe(1);
    expect(latest.actor).toBe('panel');
    expect(Array.isArray(latest.changedFields) && latest.changedFields).toContain('dueAt');
    expect((await req(`/followups/${encodeURIComponent('missing@s.whatsapp.net')}/contract-history`)).status).toBe(404);
  } finally {
    store.close();
  }
});

test('the follow-up payload carries the full contract for the panel', async () => {
  const { store, req } = setup();
  try {
    const res = await req('/ceo-settings');
    expect(res.status).toBe(200);
    const raw: unknown = await res.json();
    if (!isRecord(raw) || !Array.isArray(raw.activeThreads)) throw new Error('expected threads');
    const [thread] = raw.activeThreads;
    if (!isRecord(thread) || !isRecord(thread.contract)) throw new Error('expected contract on thread');
    expect(thread.contract.deliverable).toBe('final deck PDF in the shared folder');
    expect(thread.contract.doneWhen).toEqual(['all 12 slides filled']);
    expect(thread.contract.revision).toBe(1);
    expect(thread.contractBriefedRevision ?? null).toBeNull();
  } finally {
    store.close();
  }
});
