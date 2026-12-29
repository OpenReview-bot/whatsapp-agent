import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { registerApprovalRoundsRoutes } from '../src/crm/approval-rounds-routes';
import { ApprovalRoundsStore } from '../src/domain/approval-rounds-store';
import type { AgentDraft } from '../src/domain/types';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { deliverablesApi } from '../ui/src/api/deliverables';

const CHAT = '201000000931@s.whatsapp.net';
const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');
const originalFetch = globalThis.fetch;
const stores: ApprovalRoundsStore[] = [];
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const store of stores.splice(0)) store.close();
});
const requestUrl = (input: RequestInfo | URL): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

describe('cockpit deliverables client (#931)', () => {
  it('creates, asks for approval, lists with change notes, asks for a rating and cancels through the real routes', async () => {
    const rounds = new ApprovalRoundsStore({ dbPath: ':memory:' });
    stores.push(rounds);
    const drafts = new Map<string, AgentDraft>();
    const app = new Hono();
    registerDashboardAuth(app, OWNER_TOKEN);
    registerApprovalRoundsRoutes(app, {
      rounds, brandId: 'default',
      drafts: {
        saveDraft: (draft) => { drafts.set(draft.id, draft); },
        getDraft: (id) => drafts.get(id),
        updateDraftStatus: (id, status) => { const draft = drafts.get(id); if (draft) draft.status = status; return draft; },
      },
    });
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${OWNER_TOKEN}`);
      return app.request(requestUrl(input), { ...init, headers });
    };

    const created = await deliverablesApi.create(CHAT, 'Menu design', 1);
    expect(created).toMatchObject({ status: 'draft', changes: [] });
    expect(await deliverablesApi.requestApproval(created.id)).toMatchObject({ status: 'awaiting_client', round: 1 });
    rounds.apply('default', created.id, { type: 'answer', answer: { kind: 'changes', note: 'darker blue' }, now: Date.now() });
    const [listed] = await deliverablesApi.list(CHAT);
    expect(listed).toMatchObject({ status: 'changes_requested', changes: [{ changeRound: 1, note: 'darker blue' }] });

    await deliverablesApi.requestApproval(created.id);
    rounds.apply('default', created.id, { type: 'answer', answer: { kind: 'approve' }, now: Date.now() });
    expect(await deliverablesApi.requestSatisfaction(created.id)).toBe(true);
    expect([...drafts.keys()]).toContain(`draft_satisfaction_${created.id}`);

    const other = await deliverablesApi.create(CHAT, 'Logo', 0);
    expect(await deliverablesApi.cancel(other.id)).toMatchObject({ status: 'cancelled' });
    const refused = await deliverablesApi.cancel(other.id).then(() => 'cancelled', (error: unknown) => (error instanceof Error ? 'refused' : 'unknown'));
    expect(refused).toBe('refused');
  });
});
