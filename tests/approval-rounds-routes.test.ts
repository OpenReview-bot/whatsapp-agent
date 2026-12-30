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

function server(options: { failSave?: () => boolean; failExpire?: () => boolean } = {}) {
  const rounds = new ApprovalRoundsStore({ dbPath: ':memory:' });
  stores.push(rounds);
  const drafts: AgentDraft[] = [];
  const byId = (id: string) => drafts.find((draft) => draft.id === id);
  const app = new Hono();
  registerDashboardAuth(app, OWNER_TOKEN);
  registerApprovalRoundsRoutes(app, {
    rounds, brandId: 'default', dialect: () => 'ar-EG',
    drafts: {
      saveDraft: (draft) => {
        if (options.failSave?.()) throw new Error('disk full');
        drafts.push(draft);
      },
      getDraft: byId,
      updateDraftStatus: (id, status) => {
        if (options.failExpire?.()) throw new Error('disk full');
        const draft = byId(id);
        if (draft) draft.status = status;
        return draft;
      },
    },
  });
  return { app, rounds, drafts };
}
const post = (app: Hono, path: string, body?: unknown) =>
  app.request(path, { method: 'POST', headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

describe('approval rounds owner routes (#931)', () => {
  it('keeps deliverables to the owner session', async () => {
    const { app } = server();
    expect((await app.request(`/api/brands/default/deliverables?chatId=${CHAT}`)).status).toBeGreaterThanOrEqual(401);
    expect((await app.request('/api/brands/bad!/deliverables?chatId=x', { headers })).status).toBe(400);
    expect((await app.request('/api/brands/other/deliverables?chatId=x', { headers })).status).toBe(404);
  });

  it('asks again after the owner drops the request draft, and keeps a pending one from being doubled', async () => {
    const { app, rounds, drafts } = server();
    const { id } = rounds.create('default', { chatId: CHAT, title: 'Menu design', includedRounds: 1 });
    expect((await post(app, `/api/brands/default/deliverables/${id}/request`)).status).toBe(200);
    expect((await post(app, `/api/brands/default/deliverables/${id}/request`)).status).toBe(409);
    const [first] = drafts;
    if (!first) throw new Error('no draft');
    first.status = 'rejected';
    expect((await post(app, `/api/brands/default/deliverables/${id}/request`)).status).toBe(200);
    expect(rounds.get('default', id)).toMatchObject({ status: 'awaiting_client', round: 1 });
    expect(drafts.map((draft) => [draft.id, draft.status])).toEqual([[`draft_approval_${id}_1`, 'rejected'], [`draft_approval_${id}_1`, 'pending']]);
  });

  it('leaves the round open to retry when the draft could not be saved', async () => {
    let fail = true;
    const { app, rounds, drafts } = server({ failSave: () => fail });
    const { id } = rounds.create('default', { chatId: CHAT, title: 'Menu design', includedRounds: 1 });
    expect((await post(app, `/api/brands/default/deliverables/${id}/request`)).status).toBe(500);
    expect(rounds.get('default', id)).toMatchObject({ status: 'draft', round: 0 });
    fail = false;
    expect((await post(app, `/api/brands/default/deliverables/${id}/request`)).status).toBe(200);
    expect(drafts).toHaveLength(1);
  });

  it('expires the waiting request draft when the deliverable is cancelled', async () => {
    const { app, rounds, drafts } = server();
    const { id } = rounds.create('default', { chatId: CHAT, title: 'Menu design', includedRounds: 1 });
    await post(app, `/api/brands/default/deliverables/${id}/request`);
    expect((await post(app, `/api/brands/default/deliverables/${id}/cancel`)).status).toBe(200);
    expect(drafts[0]?.status).toBe('expired');
  });

  it('expires the request draft on a repeat cancel when the first one failed to', async () => {
    let fail = true;
    const { app, rounds, drafts } = server({ failExpire: () => fail });
    const { id } = rounds.create('default', { chatId: CHAT, title: 'Menu design', includedRounds: 1 });
    await post(app, `/api/brands/default/deliverables/${id}/request`);
    expect((await post(app, `/api/brands/default/deliverables/${id}/cancel`)).status).toBe(500);
    expect(rounds.get('default', id)?.status).toBe('cancelled');
    expect(drafts[0]?.status).toBe('pending');
    fail = false;
    expect((await post(app, `/api/brands/default/deliverables/${id}/cancel`)).status).toBe(409);
    expect(drafts[0]?.status).toBe('expired');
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

  it('drafts the one satisfaction question only after approval', async () => {
    const { app, rounds, drafts } = server();
    const { id } = rounds.create('default', { chatId: CHAT, title: 'Logo', includedRounds: 1 });
    expect((await post(app, `/api/brands/default/deliverables/${id}/satisfaction-request`)).status).toBe(409);
    rounds.apply('default', id, { type: 'request', now: 1 });
    rounds.apply('default', id, { type: 'answer', answer: { kind: 'approve' }, now: 2 });
    expect((await post(app, `/api/brands/default/deliverables/${id}/satisfaction-request`)).status).toBe(200);
    expect(drafts.at(-1)).toMatchObject({ id: `draft_satisfaction_${id}`, intent: 'crm_satisfaction_question', status: 'pending' });
    expect(drafts.at(-1)?.proposedReply).toContain('0 لـ 10');
    expect((await post(app, `/api/brands/default/deliverables/${id}/satisfaction-request`)).status).toBe(409);
  });

  it('keeps one request and one rating question open per chat, and names the brand', async () => {
    const { app, rounds } = server();
    const first = rounds.create('default', { chatId: CHAT, title: 'Logo', includedRounds: 1 });
    const second = rounds.create('default', { chatId: CHAT, title: 'Menu', includedRounds: 1 });
    expect((await post(app, `/api/brands/default/deliverables/${first.id}/request`)).status).toBe(200);
    const refused = await post(app, `/api/brands/default/deliverables/${second.id}/request`);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'another_request_waiting' });
    rounds.apply('default', first.id, { type: 'answer', answer: { kind: 'approve' }, now: 3 });
    expect((await post(app, `/api/brands/default/deliverables/${second.id}/request`)).status).toBe(200);
    rounds.apply('default', second.id, { type: 'answer', answer: { kind: 'approve' }, now: 4 });
    expect((await post(app, `/api/brands/default/deliverables/${first.id}/satisfaction-request`)).status).toBe(200);
    const second409 = await post(app, `/api/brands/default/deliverables/${second.id}/satisfaction-request`);
    expect(await second409.json()).toEqual({ error: 'another_question_waiting' });
    const listed = await (await app.request(`/api/brands/default/deliverables?chatId=${encodeURIComponent(CHAT)}`, { headers })).json();
    expect(listed).toMatchObject({ deliverables: expect.arrayContaining([expect.objectContaining({ id: first.id, ratingAsked: true }), expect.objectContaining({ id: second.id, ratingAsked: false })]) });
    expect(await (await app.request('/api/deliverables/brand', { headers })).json()).toEqual({ brandId: 'default' });
    expect((await app.request('/api/deliverables/brand')).status).toBeGreaterThanOrEqual(401);
  });

  it('reports a request whose draft was dropped as not out, and lets another deliverable ask instead', async () => {
    const { app, rounds, drafts } = server();
    const first = rounds.create('default', { chatId: CHAT, title: 'Logo', includedRounds: 1 });
    const second = rounds.create('default', { chatId: CHAT, title: 'Menu', includedRounds: 1 });
    await post(app, `/api/brands/default/deliverables/${first.id}/request`);
    const list = async (): Promise<unknown> => (await app.request(`/api/brands/default/deliverables?chatId=${encodeURIComponent(CHAT)}`, { headers })).json();
    const firstIs = (requestOut: boolean) => ({ deliverables: expect.arrayContaining([expect.objectContaining({ id: first.id, status: 'awaiting_client', requestOut })]) });
    expect(await list()).toMatchObject(firstIs(true));
    const [draft] = drafts;
    if (!draft) throw new Error('no draft');
    draft.status = 'rejected';
    expect(await list()).toMatchObject(firstIs(false));
    expect((await post(app, `/api/brands/default/deliverables/${second.id}/request`)).status).toBe(200);
    expect(rounds.get('default', first.id)?.status).toBe('draft');
    expect(rounds.awaitingForChat('default', CHAT)?.id).toBe(second.id);
  });

  it('sees a rating question out on an older deliverable behind ten newer unrated ones', async () => {
    const { app, rounds } = server();
    const approve = (id: string, now: number) => {
      rounds.apply('default', id, { type: 'request', now });
      rounds.apply('default', id, { type: 'answer', answer: { kind: 'approve' }, now: now + 1 });
    };
    const oldest = rounds.create('default', { chatId: CHAT, title: 'Oldest', includedRounds: 1 });
    approve(oldest.id, 1);
    expect((await post(app, `/api/brands/default/deliverables/${oldest.id}/satisfaction-request`)).status).toBe(200);
    // Approved deliverables are no longer open, so each is made and approved in turn under the open cap.
    const newer = Array.from({ length: 11 }, (_, i) => {
      const item = rounds.create('default', { chatId: CHAT, title: `Item ${i}`, includedRounds: 1 });
      approve(item.id, 10 + i * 2);
      return item;
    });
    const last = newer.at(-1);
    if (!last) throw new Error('no deliverable');
    const refused = await post(app, `/api/brands/default/deliverables/${last.id}/satisfaction-request`);
    expect(await refused.json()).toEqual({ error: 'another_question_waiting' });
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
