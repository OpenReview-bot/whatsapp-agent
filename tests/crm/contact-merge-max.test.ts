import { describe, expect, test } from 'bun:test';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import {
  canonicalizeParticipantJid,
  canonicalizePhoneDigits,
  normalizePhoneToChatId,
  samePhoneIdentity,
} from '../../src/crm/phone';
import { applyContactMerge, findDuplicateGroups, planContactMerge } from '../../src/crm/contact-merge';
import { applyPhoneBackfill, scanPhoneBackfill } from '../../src/crm/contact-backfill';
import { MemoryStore } from '../../src/domain/memory-store';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const CANON = '201012345678@s.whatsapp.net';
const LEGACY = '01012345678@s.whatsapp.net';
const INTL00 = '00201012345678@s.whatsapp.net';

function createTestStore(): MemoryStore {
  return new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
}

function createTestApp(store: MemoryStore) {
  const moderatorAgent = new ModeratorAgent(
    llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('Unexpected Gemini call'); } }),
    store,
  );
  return createApiServer({ memoryStore: store, moderatorAgent, sse: new SSEBroadcaster() });
}

async function readJsonObject(res: Response): Promise<Record<string, unknown>> {
  const value: unknown = await res.json();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected JSON object');
  return Object.fromEntries(Object.entries(value));
}

function seedPair(store: MemoryStore) {
  store.saveChat({ id: LEGACY, name: 'Legacy Name', unreadCount: 2, lastMessage: 'old', lastTimestamp: 1000, isGroup: false, agentMode: 'human' });
  store.saveChat({ id: CANON, name: '+201012345678', unreadCount: 1, lastMessage: 'new', lastTimestamp: 2000, isGroup: false, agentMode: 'autopilot' });
  store.addMessage({ id: 'm-legacy', chatId: LEGACY, sender: LEGACY, text: 'from legacy', timestamp: 1000, isFromMe: false, type: 'text' });
  store.addMessage({ id: 'm-canon', chatId: CANON, sender: CANON, text: 'from canon', timestamp: 2000, isFromMe: false, type: 'text' });
  store.saveDossier({ chatId: LEGACY, name: 'Legacy Name', phone: '+01012345678', stage: 'customer', facts: ['likes tea', 'shared fact'], commitments: ['call friday'], notes: 'legacy note', updatedAt: 1000 });
  store.saveDossier({ chatId: CANON, name: '+201012345678', phone: '+201012345678', stage: 'lead', facts: ['Shared Fact', 'canon fact'], commitments: [], preferredTone: 'warm', notes: 'canon note', updatedAt: 2000 });
  const crm = store.getCrmStore();
  crm.addTagToContact(LEGACY, 'vip-legacy');
  crm.addTagToContact(CANON, 'canon-tag');
  crm.addTagToContact(LEGACY, 'canon-tag');
  store.getBroadcastStore().markOptOut(LEGACY, 'STOP');
}

describe('phone normalizer hardening (#414 max)', () => {
  test('Arabic-Indic and fullwidth digits canonicalize', () => {
    expect(normalizePhoneToChatId('٠١٠١٢٣٤٥٦٧٨')?.chatId).toBe(CANON);
    expect(normalizePhoneToChatId('+٢٠ ١٠١ ٢٣٤ ٥٦٧٨')?.chatId).toBe(CANON);
    expect(normalizePhoneToChatId('۰۱۰۱۲۳۴۵۶۷۸')?.chatId).toBe(CANON);
    expect(normalizePhoneToChatId('０１０１２３４５６７８')?.chatId).toBe(CANON);
  });

  test('extensions and letters are rejected explicitly, never folded into the number', () => {
    expect(normalizePhoneToChatId('+201012345678 ext 123')).toBeNull();
    expect(normalizePhoneToChatId('01012345678 x42')).toBeNull();
    expect(normalizePhoneToChatId('call 01012345678')).toBeNull();
    expect(normalizePhoneToChatId('01012345678 تحويلة 5')).toBeNull();
  });

  test('trunk (0) notation and CC+0 forms collapse to canonical', () => {
    expect(normalizePhoneToChatId('+20 (0)101 234 5678')?.chatId).toBe(CANON);
    expect(normalizePhoneToChatId('0020 (0)1012345678')?.chatId).toBe(CANON);
    expect(normalizePhoneToChatId('2001012345678')?.chatId).toBe(CANON);
    expect(normalizePhoneToChatId('+0 1012345678')).toBeNull();
  });

  test('phone JIDs canonicalize (legacy, 00, device, c.us); non-phone JIDs preserved exactly', () => {
    expect(normalizePhoneToChatId(LEGACY)?.chatId).toBe(CANON);
    expect(normalizePhoneToChatId(INTL00)?.chatId).toBe(CANON);
    expect(normalizePhoneToChatId('201012345678:5@s.whatsapp.net')?.chatId).toBe(CANON);
    expect(normalizePhoneToChatId('201012345678@c.us')?.chatId).toBe(CANON);
    expect(normalizePhoneToChatId('123456789012345@lid')?.chatId).toBe('123456789012345@lid');
    expect(normalizePhoneToChatId('120363012345678901@g.us')?.chatId).toBe('120363012345678901@g.us');
    expect(normalizePhoneToChatId('status@broadcast')?.chatId).toBe('status@broadcast');
    expect(normalizePhoneToChatId('0@s.whatsapp.net')?.chatId).toBe('0@s.whatsapp.net');
    expect(normalizePhoneToChatId('123@s.whatsapp.net')).toBeNull();
    expect(canonicalizePhoneDigits('201012345678:12@s.whatsapp.net')).toBe('201012345678');
  });

  test('participant JID canonicalization and identity comparison', () => {
    expect(canonicalizeParticipantJid('01012345678@s.whatsapp.net')).toBe(CANON);
    expect(canonicalizeParticipantJid('201012345678:3@s.whatsapp.net')).toBe(CANON);
    expect(canonicalizeParticipantJid('123456789012345@lid')).toBe('123456789012345@lid');
    expect(canonicalizeParticipantJid('120363012345678901@g.us')).toBe('120363012345678901@g.us');
    expect(canonicalizeParticipantJid('status@broadcast')).toBe('status@broadcast');
    expect(canonicalizeParticipantJid('120363012345678901@newsletter')).toBe('120363012345678901@newsletter');
    expect(samePhoneIdentity('01012345678', CANON)).toBe(true);
    expect(samePhoneIdentity('+20 101 234 5678', LEGACY)).toBe(true);
    expect(samePhoneIdentity('123456789012345@lid', CANON)).toBe(false);
    expect(samePhoneIdentity('201098765432@s.whatsapp.net', CANON)).toBe(false);
  });
});

describe('contact merge tooling (#414 max)', () => {
  test('duplicate groups classify exact phone-variant groups and suggest the canonical survivor', () => {
    const store = createTestStore();
    seedPair(store);
    const groups = findDuplicateGroups(store);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.canonicalDigits).toBe('201012345678');
    expect(groups[0]?.classification).toBe('exact');
    expect(groups[0]?.suggestedSurvivorChatId).toBe(CANON);
    expect(groups[0]?.members.map((m) => m.chatId).toSorted()).toEqual([CANON, LEGACY].toSorted());
  });

  test('dry-run plan previews field conflicts, tag union, counts and restrictive consent without writing', () => {
    const store = createTestStore();
    seedPair(store);
    const plan = planContactMerge(store, store.getCrmStore(), { sourceChatId: LEGACY, survivorChatId: CANON });
    expect(plan.classification).toBe('exact');
    expect(plan.mergedDossier.name).toBe('Legacy Name');
    expect(plan.mergedDossier.stage).toBe('customer');
    expect(plan.mergedDossier.facts).toEqual(['Shared Fact', 'canon fact', 'likes tea']);
    expect(plan.mergedDossier.commitments).toEqual(['call friday']);
    expect(plan.mergedDossier.notes).toContain('canon note');
    expect(plan.mergedDossier.notes).toContain('legacy note');
    expect(plan.tags.union.toSorted()).toEqual(['canon-tag', 'vip-legacy']);
    expect(plan.consent).toEqual({ sourceOptedOut: true, survivorOptedOut: false, resultOptedOut: true });
    expect(plan.counts.source.messages).toBe(1);
    // dry run wrote nothing
    expect(store.getDossier(LEGACY)?.name).toBe('Legacy Name');
    expect(store.getMessages(LEGACY, 10)).toHaveLength(1);
  });

  test('apply merges dossiers, messages, tags and opt-out; audit recorded; second apply idempotent', () => {
    const store = createTestStore();
    seedPair(store);
    const crm = store.getCrmStore();
    const result = applyContactMerge(store, crm, {
      sourceChatId: LEGACY, survivorChatId: CANON, idempotencyKey: 'merge-test-1', actor: 'test',
    });
    expect(result.alreadyMerged).toBe(false);
    expect(store.getDossier(LEGACY)).toBeUndefined();
    expect(store.getChat(LEGACY)).toBeUndefined();
    const survivor = store.getDossier(CANON);
    expect(survivor?.name).toBe('Legacy Name');
    expect(survivor?.stage).toBe('customer');
    expect(survivor?.phone).toBe('+201012345678');
    expect(store.getMessages(CANON, 10).map((m) => m.id).toSorted()).toEqual(['m-canon', 'm-legacy']);
    expect(store.getMessages(CANON, 10).find((m) => m.id === 'm-legacy')?.sender).toBe(CANON);
    expect(crm.getContactTags(CANON).map((t) => t.name).toSorted()).toEqual(['canon-tag', 'vip-legacy']);
    expect(store.getBroadcastStore().isOptedOut(CANON)).toBe(true);
    expect(store.getChat(CANON)?.agentMode).toBe('human');
    // unread counts sum: legacy (2 seeded + 1 inbound) + canonical (1 seeded + 1 inbound)
    expect(store.getChat(CANON)?.unreadCount).toBe(5);
    expect(crm.listContactMerges()).toHaveLength(1);
    expect(crm.listContactMerges()[0]?.sourceChatId).toBe(LEGACY);

    const again = applyContactMerge(store, crm, {
      sourceChatId: LEGACY, survivorChatId: CANON, idempotencyKey: 'merge-test-1', actor: 'test',
    });
    expect(again.alreadyMerged).toBe(true);
    expect(crm.listContactMerges()).toHaveLength(1);
    expect(store.getMessages(CANON, 10)).toHaveLength(2);
  });

  test('merging unrelated identities is refused; LID-linked matches need explicit ambiguity acknowledgement', () => {
    const store = createTestStore();
    seedPair(store);
    store.saveDossier({ chatId: '201098765432@s.whatsapp.net', name: 'Other', phone: '+201098765432', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    expect(() => planContactMerge(store, store.getCrmStore(), { sourceChatId: '201098765432@s.whatsapp.net', survivorChatId: CANON })).toThrow();

    store.saveDossier({ chatId: '123456789012345@lid', name: 'Lid Person', phone: '+201012345678', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    const groups = findDuplicateGroups(store);
    const ambiguous = groups.find((g) => g.members.some((m) => m.chatId.endsWith('@lid')));
    expect(ambiguous?.classification).toBe('ambiguous');
    expect(() => applyContactMerge(store, store.getCrmStore(), { sourceChatId: '123456789012345@lid', survivorChatId: CANON })).toThrow();
    const ok = applyContactMerge(store, store.getCrmStore(), { sourceChatId: '123456789012345@lid', survivorChatId: CANON, acknowledgeAmbiguous: true });
    expect(ok.alreadyMerged).toBe(false);
  });

  test('broadcast recipients dedupe by campaign keeping the most advanced status', () => {
    const store = createTestStore();
    seedPair(store);
    const broadcast = store.getBroadcastStore();
    const campaign = broadcast.createCampaign({
      name: 'C', goal: 'g', transport: 'baileys', approvalMode: 'preview_approve', status: 'draft',
      audienceFilter: {}, richContent: { kind: 'text', messageGoal: 'hi' },
      followUp: { enabled: false, delayMinutes: 120, maxFollowUps: 1, triggerOn: 'read_no_reply', messagePrompt: 'Check in' },
      pacing: { minDelayMs: 2500, maxDelayMs: 6500 }, createdBy: 'owner',
    });
    broadcast.addRecipients(campaign.id, [
      { chatId: LEGACY, contactName: 'Legacy', personalizedText: 'hi', richContent: { kind: 'text', messageGoal: 'hi' }, status: 'approved' },
      { chatId: CANON, contactName: 'Canon', personalizedText: 'hi', richContent: { kind: 'text', messageGoal: 'hi' }, status: 'approved' },
    ]);
    const legacyRecipient = broadcast.listRecipients(campaign.id).find((r) => r.chatId === LEGACY);
    if (!legacyRecipient) throw new Error('recipient missing');
    broadcast.updateRecipientDelivery(legacyRecipient.id, { status: 'read', readAt: Date.now() });
    applyContactMerge(store, store.getCrmStore(), { sourceChatId: LEGACY, survivorChatId: CANON });
    const recipients = broadcast.listRecipients(campaign.id);
    expect(recipients).toHaveLength(1);
    expect(recipients[0]?.chatId).toBe(CANON);
    expect(recipients[0]?.status).toBe('read');
  });
});

describe('phone backfill (#414 max)', () => {
  test('scan classifies renamable, collision, invalid and non-phone contacts', () => {
    const store = createTestStore();
    store.saveDossier({ chatId: LEGACY, name: 'Legacy', phone: '+01012345678', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    store.saveDossier({ chatId: '00201098765432@s.whatsapp.net', name: 'Intl', phone: '+00201098765432', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    store.saveDossier({ chatId: '201098765432@s.whatsapp.net', name: 'Canon', phone: '+201098765432', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    store.saveDossier({ chatId: '123456789012345@lid', name: 'Lid', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    store.saveDossier({ chatId: '999@s.whatsapp.net', name: 'Bad', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    const scan = scanPhoneBackfill(store);
    expect(scan.renamable.map((r) => r.from)).toEqual([LEGACY]);
    expect(scan.collisions).toHaveLength(1);
    expect(scan.collisions[0]?.existingChatId).toBe('201098765432@s.whatsapp.net');
    expect(scan.invalid.map((i) => i.chatId)).toContain('999@s.whatsapp.net');
    expect(scan.skippedNonPhone).toBeGreaterThanOrEqual(1);
  });

  test('dry-run changes nothing; apply renames idempotently in resumable batches and never auto-merges collisions', () => {
    const store = createTestStore();
    store.saveChat({ id: LEGACY, name: 'Legacy', unreadCount: 0, lastTimestamp: 1, isGroup: false, agentMode: 'copilot' });
    store.addMessage({ id: 'm1', chatId: LEGACY, sender: LEGACY, text: 'hi', timestamp: 1, isFromMe: false, type: 'text' });
    store.saveDossier({ chatId: LEGACY, name: 'Legacy', phone: '+01012345678', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    store.saveDossier({ chatId: '00201098765432@s.whatsapp.net', name: 'Intl', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    store.saveDossier({ chatId: '201098765432@s.whatsapp.net', name: 'Canon', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });

    const dry = applyPhoneBackfill(store, store.getCrmStore(), { dryRun: true });
    expect(dry.renamed).toBe(0);
    expect(store.getDossier(LEGACY)).toBeDefined();

    const first = applyPhoneBackfill(store, store.getCrmStore(), { dryRun: false, batchSize: 1 });
    expect(first.done).toBe(false);
    const second = applyPhoneBackfill(store, store.getCrmStore(), { dryRun: false, batchSize: 1, cursor: first.nextCursor });
    expect(second.done).toBe(true);
    expect(store.getDossier(LEGACY)).toBeUndefined();
    expect(store.getDossier(CANON)?.phone).toBe('+201012345678');
    expect(store.getMessages(CANON, 10)).toHaveLength(1);
    // collision untouched for operator merge
    expect(store.getDossier('00201098765432@s.whatsapp.net')).toBeDefined();
    expect(store.getDossier('201098765432@s.whatsapp.net')).toBeDefined();
    // idempotent re-run
    const rerun = applyPhoneBackfill(store, store.getCrmStore(), { dryRun: false });
    expect(rerun.renamed).toBe(0);
    expect(rerun.done).toBe(true);
  });
});

describe('merge/backfill API contracts (#414 max)', () => {
  test('duplicates, preview, merge (confirm-gated) and audit endpoints', async () => {
    const store = createTestStore();
    seedPair(store);
    const app = createTestApp(store);

    const dupRes = await app.request('/api/crm/contacts/duplicates');
    expect(dupRes.status).toBe(200);
    const dupBody = await readJsonObject(dupRes);
    expect(Array.isArray(dupBody.groups) ? dupBody.groups : []).toHaveLength(1);

    const previewRes = await app.request('/api/crm/contacts/merge/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceChatId: LEGACY }),
    });
    expect(previewRes.status).toBe(200);
    const preview = await readJsonObject(previewRes);
    expect(preview.survivorChatId).toBe(CANON);
    expect(store.getDossier(LEGACY)).toBeDefined();

    const noConfirm = await app.request('/api/crm/contacts/merge', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceChatId: LEGACY, survivorChatId: CANON }),
    });
    expect(noConfirm.status).toBe(400);
    expect(store.getDossier(LEGACY)).toBeDefined();

    const mergeRes = await app.request('/api/crm/contacts/merge', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceChatId: LEGACY, survivorChatId: CANON, confirm: true, idempotencyKey: 'api-1' }),
    });
    expect(mergeRes.status).toBe(200);
    expect(store.getDossier(LEGACY)).toBeUndefined();

    const auditRes = await app.request('/api/crm/contacts/merges');
    const auditBody = await readJsonObject(auditRes);
    expect(Array.isArray(auditBody.merges) ? auditBody.merges : []).toHaveLength(1);
  });

  test('backfill endpoint defaults to dry-run and requires confirm to apply', async () => {
    const store = createTestStore();
    store.saveDossier({ chatId: LEGACY, name: 'Legacy', phone: '+01012345678', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    const app = createTestApp(store);
    const dryRes = await app.request('/api/crm/contacts/backfill', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(dryRes.status).toBe(200);
    const dry = await readJsonObject(dryRes);
    expect(dry.dryRun).toBe(true);
    expect(store.getDossier(LEGACY)).toBeDefined();

    const noConfirm = await app.request('/api/crm/contacts/backfill', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dryRun: false }),
    });
    expect(noConfirm.status).toBe(400);

    const applyRes = await app.request('/api/crm/contacts/backfill', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dryRun: false, confirm: true }),
    });
    expect(applyRes.status).toBe(200);
    expect(store.getDossier(CANON)).toBeDefined();
  });

  test('contact search matches phone variants and Arabic-Indic digits', async () => {
    const store = createTestStore();
    store.saveDossier({ chatId: LEGACY, name: 'Legacy', phone: '+01012345678', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    const app = createTestApp(store);
    for (const q of ['01012345678', '+201012345678', '٠١٠١٢٣٤٥٦٧٨', '101234']) {
      const res = await app.request(`/api/crm/contacts?search=${encodeURIComponent(q)}`);
      const body = await readJsonObject(res);
      const contacts = Array.isArray(body.contacts) ? body.contacts : [];
      expect(contacts).toHaveLength(1);
    }
  });

  test('v1 contacts phone lookup resolves variants; upsert by legacy JID lands on canonical', async () => {
    const store = createTestStore();
    store.saveDossier({ chatId: LEGACY, name: 'Legacy', phone: '+01012345678', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    const app = createTestApp(store);
    const keyRes = await app.request('/api/crm/api-keys', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Sync', scopes: ['contacts:read', 'contacts:write'] }),
    });
    const keyBody = await readJsonObject(keyRes);
    const key = typeof keyBody.plaintextKey === 'string' ? keyBody.plaintextKey : '';
    const lookup = await app.request(`/api/v1/contacts?phone=${encodeURIComponent('+201012345678')}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(lookup.status).toBe(200);
    const lookupBody = await readJsonObject(lookup);
    expect(Array.isArray(lookupBody.data) ? lookupBody.data : []).toHaveLength(1);

    const upsert = await app.request('/api/v1/contacts', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ chatId: '01098765432@s.whatsapp.net', name: 'Via Legacy Jid' }),
    });
    expect(upsert.status).toBe(201);
    expect(store.getDossier('201098765432@s.whatsapp.net')?.name).toBe('Via Legacy Jid');
  });
});

async function cliHarness(name: string) {
  const { join } = await import('node:path');
  const { testDataDir } = await import('../helpers/test-data-dir');
  const { probeEnvironment } = await import('../../src/persistence/supported-versions');
  const dir = testDataDir(name);
  const cli = (...args: string[]) => {
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, '..', '..', 'src', 'cli.ts'), ...args], {
      env: { ...probeEnvironment(dir) },
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { code: run.exitCode, out: `${run.stdout.toString()}${run.stderr.toString()}` };
  };
  return { dir, cli };
}

describe('contact dedupe CLI (#414 max)', () => {

  test('duplicates and merge preview run from the CLI', async () => {
    const { dir, cli } = await cliHarness('contact-merge-cli-preview');
    const seed = new MemoryStore({ dataDir: dir });
    seedPair(seed);
    seed.close();
    const dupes = cli('contact', 'duplicates');
    expect(dupes.code).toBe(0);
    expect(dupes.out).toContain('201012345678');
    const preview = cli('contact', 'merge', LEGACY, CANON);
    expect(preview.code).toBe(0);
    expect(preview.out).toContain('Dry run only');
  }, 60_000);

  test('merge applies from the CLI and is audited', async () => {
    const { dir, cli } = await cliHarness('contact-merge-cli-apply');
    const seed = new MemoryStore({ dataDir: dir });
    seedPair(seed);
    seed.close();
    const applied = cli('contact', 'merge', LEGACY, CANON, '--yes', '--idempotency-key', 'cli-1');
    expect(applied.code).toBe(0);
    expect(applied.out).toContain('Merged');
    const check = new MemoryStore({ dataDir: dir });
    expect(check.getDossier(LEGACY)).toBeUndefined();
    expect(check.getMessages(CANON, 10)).toHaveLength(2);
    expect(check.getCrmStore().listContactMerges()).toHaveLength(1);
    check.close();
  }, 60_000);

  test('a repeat merge finishes an attribution carry the first run left behind', async () => {
    const { dir, cli } = await cliHarness('contact-merge-cli-carry-retry');
    const seed = new MemoryStore({ dataDir: dir });
    seedPair(seed);
    seed.close();
    expect(cli('contact', 'merge', LEGACY, CANON, '--yes').code).toBe(0);
    const { AttributionStore } = await import('../../src/attribution/store');
    const { dataFilePath } = await import('../../src/persistence/sqlite/data-files');
    const dbPath = dataFilePath('attribution', dir);
    const left = new AttributionStore({ dbPath });
    left.recordTouch({ brandId: 'default', chatId: LEGACY, platform: 'meta', clickId: 'clid-left', capturedAt: 1 });
    left.close();
    const again = cli('contact', 'merge', LEGACY, CANON, '--yes');
    expect(again.code).toBe(0);
    expect(again.out).toContain('Already merged');
    const check = new AttributionStore({ dbPath });
    expect(check.listTouches('default', LEGACY)).toHaveLength(0);
    expect(check.listTouches('default', CANON).map((t) => t.clickId)).toEqual(['clid-left']);
    check.close();
  }, 60_000);

  test('backfill refuses without --yes and canonicalizes with it', async () => {
    const { dir, cli } = await cliHarness('contact-backfill-cli');
    const seed = new MemoryStore({ dataDir: dir });
    seed.saveDossier({ chatId: LEGACY, name: 'Legacy', phone: '+01012345678', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    seed.close();
    const badBatch = cli('contact', 'backfill', '--apply', '--yes', '--batch', 'abc');
    expect(badBatch.code).toBe(1);
    expect(badBatch.out).toContain('--batch N');
    expect(cli('contact', 'backfill', '--batch', '0').code).toBe(1);
    const refused = cli('contact', 'backfill', '--apply');
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('--yes');
    const applied = cli('contact', 'backfill', '--apply', '--yes');
    expect(applied.code).toBe(0);
    expect(applied.out).toContain('Backfill applied: 1');
    const check = new MemoryStore({ dataDir: dir });
    expect(check.getDossier(CANON)?.phone).toBe('+201012345678');
    check.close();
  }, 60_000);
});

describe('send + audience canonicalization (#414 max)', () => {
  test('send boundary routes variant chat ids to canonical and records under canonical', async () => {
    const { SendIntentService } = await import('../../src/domain/send-intent-service');
    const store = createTestStore();
    const sentTo: string[] = [];
    const service = new SendIntentService({
      memoryStore: store,
      sendText: async (chatId: string) => { sentTo.push(chatId); return { messageId: 'native-1' }; },
    });
    const result = await service.sendText({
      sourceKind: 'ui', sourceId: 'canon-send-1', sourceRevision: 1, actionKind: 'text',
      chatId: LEGACY, text: 'hello', policyRevision: 1,
    });
    expect(sentTo).toEqual([CANON]);
    expect(result.intent.chatId).toBe(CANON);
    expect(store.getMessages(CANON, 10)).toHaveLength(1);
  });

  test('autopilot send is blocked when a variant chat is under manual handling', async () => {
    const { SendIntentService } = await import('../../src/domain/send-intent-service');
    const store = createTestStore();
    store.saveChat({ id: LEGACY, name: 'Legacy', unreadCount: 0, lastTimestamp: 1, isGroup: false, agentMode: 'human' });
    store.saveChat({ id: CANON, name: 'Canon', unreadCount: 0, lastTimestamp: 2, isGroup: false, agentMode: 'autopilot' });
    const service = new SendIntentService({
      memoryStore: store,
      sendText: async () => ({ messageId: 'native-1' }),
    });
    expect(service.sendText({
      sourceKind: 'autopilot', sourceId: 'canon-send-2', sourceRevision: 1, actionKind: 'text',
      chatId: CANON, text: 'hello', policyRevision: 1,
    })).rejects.toThrow(/not autopilot/);
  });

  test('broadcast audience chatIds filter canonicalizes variants', () => {
    const store = createTestStore();
    store.saveChat({ id: CANON, name: 'Canon', unreadCount: 0, lastTimestamp: 2, isGroup: false, agentMode: 'autopilot' });
    store.addMessage({ id: 'm1', chatId: CANON, sender: CANON, text: 'hi', timestamp: 2, isFromMe: false, type: 'text' });
    const eligible = store.getBroadcastStore().findEligibleAudience({ chatIds: [LEGACY] });
    expect(eligible.map((c) => c.chatId)).toEqual([CANON]);
  });
});

describe('dossier paging (#414 max)', () => {
  test('duplicate discovery pages past the 500-dossier store cap', () => {
    const store = createTestStore();
    for (let i = 0; i < 501; i++) {
      store.saveDossier({
        chatId: `2010000${String(i).padStart(5, '0')}@s.whatsapp.net`,
        name: `Filler ${i}`, stage: 'lead', facts: [], commitments: [], updatedAt: 10000 + i,
      });
    }
    store.saveDossier({ chatId: LEGACY, name: 'Legacy', phone: '+01012345678', stage: 'lead', facts: [], commitments: [], updatedAt: 1 });
    store.saveDossier({ chatId: CANON, name: 'Canon', phone: '+201012345678', stage: 'lead', facts: [], commitments: [], updatedAt: 2 });
    expect(store.listAllDossiers()).toHaveLength(503);
    const groups = findDuplicateGroups(store);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.canonicalDigits).toBe('201012345678');
  });
});
