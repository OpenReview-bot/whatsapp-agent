import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { approvalRequestText, registerApprovalRoundsRoutes } from '../src/crm/approval-rounds-routes';
import { readClientAnswer } from '../src/domain/approval-rounds';
import { ApprovalRoundsStore } from '../src/domain/approval-rounds-store';
import type { AgentDraft } from '../src/domain/types';
import { registerDashboardAuth } from '../src/server/dashboard-auth';

const CHAT = '201000000931@s.whatsapp.net';
const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');
const headers = { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
const stores: ApprovalRoundsStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function server() {
  const rounds = new ApprovalRoundsStore({ dbPath: ':memory:' });
  stores.push(rounds);
  const drafts: AgentDraft[] = [];
  const app = new Hono();
  registerDashboardAuth(app, OWNER_TOKEN);
  registerApprovalRoundsRoutes(app, { rounds, drafts: { saveDraft: (draft) => { drafts.push(draft); } }, dialect: () => 'ar-EG' });
  return { app, rounds, drafts };
}
const post = (app: Hono, path: string, body?: unknown) =>
  app.request(path, { method: 'POST', headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

describe('approval rounds owner routes (#931)', () => {
  it('keeps deliverables to the owner session', async () => {
    const { app } = server();
    expect((await app.request(`/api/brands/default/deliverables?chatId=${CHAT}`)).status).toBeGreaterThanOrEqual(401);
    expect((await app.request('/api/brands/bad!/deliverables?chatId=x', { headers })).status).toBe(400);
  });

  it('creates a deliverable, drafts the request in the client chat, and lists it with its changes', async () => {
    const { app, rounds, drafts } = server();
    const created = await post(app, '/api/brands/default/deliverables', { chatId: CHAT, title: 'Menu design', includedRounds: 1 });
    expect(created.status).toBe(201);
    const [deliverable] = rounds.listForChat('default', CHAT);
    if (!deliverable) throw new Error('deliverable was not created');

    const requested = await post(app, `/api/brands/default/deliverables/${deliverable.id}/request`);
    expect(requested.status).toBe(200);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ id: `draft_approval_${deliverable.id}_1`, chatId: CHAT, status: 'pending', intent: 'crm_approval_request' });
    expect(drafts[0]?.proposedReply).toContain('Menu design');
    expect((await post(app, `/api/brands/default/deliverables/${deliverable.id}/request`)).status).toBe(409);

    rounds.apply('default', deliverable.id, { type: 'answer', answer: { kind: 'changes', note: 'darker blue' }, now: Date.now() });
    const listed = await (await app.request(`/api/brands/default/deliverables?chatId=${encodeURIComponent(CHAT)}`, { headers })).json();
    expect(listed).toMatchObject({ deliverables: [{ id: deliverable.id, status: 'changes_requested', changes: [{ changeRound: 1, note: 'darker blue' }] }] });

    expect((await post(app, `/api/brands/default/deliverables/${deliverable.id}/cancel`)).status).toBe(200);
    expect((await post(app, `/api/brands/default/deliverables/${deliverable.id}/cancel`)).status).toBe(409);
    expect((await post(app, '/api/brands/default/deliverables/dl_missing/request')).status).toBe(404);
  });

  it('refuses bad input', async () => {
    const { app } = server();
    expect((await post(app, '/api/brands/default/deliverables', { chatId: CHAT, title: '', includedRounds: 1 })).status).toBe(400);
    expect((await post(app, '/api/brands/default/deliverables', { chatId: CHAT, title: 'x', includedRounds: 99 })).status).toBe(400);
    expect((await post(app, '/api/brands/default/deliverables', { title: 'x', includedRounds: 1 })).status).toBe(400);
    expect((await app.request('/api/brands/default/deliverables', { headers })).status).toBe(400);
  });

  it('words the request so the reply words it names are the ones read back', () => {
    for (const dialect of ['ar-EG', 'ar-SA', 'en'] as const) {
      const text = approvalRequestText('Logo', 2, dialect);
      const word = dialect === 'en' ? 'approved' : 'موافق';
      expect(text).toContain(word);
      expect(readClientAnswer(word)).toEqual({ kind: 'approve' });
    }
    expect(readClientAnswer('تعديل: أكبر')).toMatchObject({ kind: 'changes' });
    expect(readClientAnswer('changes: bigger')).toMatchObject({ kind: 'changes' });
  });
});
