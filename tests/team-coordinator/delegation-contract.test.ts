import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CeoExecutiveSettingsStore, type CeoFollowUpThread, type DelegationContract } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler, captureDelegationContract } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

function requireThread(thread: CeoFollowUpThread | undefined): CeoFollowUpThread {
  if (!thread) throw new Error('expected the store to return the thread');
  return thread;
}

const contract = (overrides: Partial<DelegationContract> = {}): DelegationContract => ({
  deliverable: 'final deck PDF in the shared folder',
  doneWhen: ['all 12 slides filled', 'numbers match finance'],
  dueAt: 1_800_000,
  authority: 'decide_within_scope',
  scopeNotes: 'budget up to 5,000 EGP',
  checkInEveryMinutes: 90,
  verifier: 'ceo',
  criticality: 'high',
  revision: 1,
  ...overrides,
});

describe('#304 a delegated task carries a contract', () => {
  it('leaves a thread without a contract exactly as it was', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const thread = store.upsertFollowUpThread({ chatId: 'a@s.whatsapp.net', taskSummary: 'Q1 deck', ceoChatId: 'ceo@s.whatsapp.net' });
      expect(thread?.contract ?? null).toBeNull();
      expect(thread?.status).toBe('active');
    } finally {
      store.close();
    }
  });

  it('round-trips every field, including the verifier and the done criteria', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const thread = store.upsertFollowUpThread({ chatId: 'b@s.whatsapp.net', taskSummary: 'Q1 deck', ceoChatId: 'ceo@s.whatsapp.net' });
      const saved = store.setDelegationContract(requireThread(thread).id, contract());
      expect(saved?.contract).toMatchObject({
        deliverable: 'final deck PDF in the shared folder',
        doneWhen: ['all 12 slides filled', 'numbers match finance'],
        dueAt: 1_800_000,
        authority: 'decide_within_scope',
        scopeNotes: 'budget up to 5,000 EGP',
        checkInEveryMinutes: 90,
        verifier: 'ceo',
        criticality: 'high',
        revision: 1,
      });
    } finally {
      store.close();
    }
  });

  it('bumps the revision on every change, because a reply answers the revision it saw', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const thread = store.upsertFollowUpThread({ chatId: 'c@s.whatsapp.net', taskSummary: 'Q1 deck', ceoChatId: 'ceo@s.whatsapp.net' });
      store.setDelegationContract(requireThread(thread).id, contract());
      const second = store.setDelegationContract(requireThread(thread).id, contract({ dueAt: 1_900_000, verifier: { rosterMemberId: 'member-1' } }));
      expect(second?.contract?.revision).toBe(2);
      expect(second?.contract?.dueAt).toBe(1_900_000);
      expect(second?.contract?.verifier).toEqual({ rosterMemberId: 'member-1' });
    } finally {
      store.close();
    }
  });

  it('keeps a contract on the thread it belongs to and not on its neighbours', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const one = store.upsertFollowUpThread({ chatId: 'd@s.whatsapp.net', taskSummary: 'deck', ceoChatId: 'ceo@s.whatsapp.net' });
      const two = store.upsertFollowUpThread({ chatId: 'e@s.whatsapp.net', taskSummary: 'budget', ceoChatId: 'ceo@s.whatsapp.net' });
      store.setDelegationContract(requireThread(one).id, contract());
      expect(store.getFollowUpThread(requireThread(one).id)?.contract?.deliverable).toBe('final deck PDF in the shared folder');
      expect(store.getFollowUpThread(requireThread(two).id)?.contract ?? null).toBeNull();
    } finally {
      store.close();
    }
  });

  it('reads a stored contract back from a reopened database, so it survives a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delegation-contract-'));
    try {
      const first = new CeoExecutiveSettingsStore(dir);
      const thread = first.upsertFollowUpThread({ chatId: 'f@s.whatsapp.net', taskSummary: 'deck', ceoChatId: 'ceo@s.whatsapp.net' });
      // #304 remainder: 'none' persists below high; the policy raises it to the CEO on high work,
      // so this round-trip uses signal-free terms (the shared fixture carries budget/finance words).
      first.setDelegationContract(requireThread(thread).id, contract({
        verifier: 'none', criticality: 'normal', scopeNotes: null, doneWhen: ['all 12 slides filled'],
      }));
      first.close();

      const reopened = new CeoExecutiveSettingsStore(dir);
      try {
        const reread = reopened.getFollowUpThread('f@s.whatsapp.net');
        expect(reread?.contract?.verifier).toBe('none');
        expect(reread?.contract?.doneWhen).toEqual(['all 12 slides filled']);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('#304 the migration itself', () => {
  it('keeps the delegation contract columns nullable on the current schema', async () => {
    const { openDatabase } = await import('../../src/persistence/sqlite/datastore');
    const { readSchemaVersions } = await import('../../src/persistence/sqlite/migrations');
    const { dataFilePath } = await import('../../src/persistence/sqlite/data-files');
    const dir = mkdtempSync(join(tmpdir(), 'delegation-contract-'));
    const store = new CeoExecutiveSettingsStore(dir);
    try {
      store.upsertFollowUpThread({ chatId: 'g@s.whatsapp.net', taskSummary: 'deck', ceoChatId: 'ceo@s.whatsapp.net' });
      const db = openDatabase(dataFilePath('executive', dir));
      try {
        const version = readSchemaVersions(db).find((entry) => entry.store === 'executive')?.version;
        // The contract columns must survive every later migration on the same store.
        expect(version).toBeGreaterThanOrEqual(11);
        expect(db.query('SELECT name FROM schema_migrations WHERE store = ? AND version = 11').get('executive')).toEqual({ name: 'delegation_contract' });
        const columns = db.query<{ name: string; notnull: number }, []>('PRAGMA table_info(ceo_followup_threads)').all()
          .filter((column) => column.name.startsWith('contract_'));
        expect(columns.map((column) => column.name).toSorted()).toEqual([
          'contract_authority', 'contract_briefed_revision',
          'contract_briefing_draft_id',
          'contract_briefing_draft_revision', 'contract_checkin_minutes', 'contract_criticality',
          'contract_deliverable', 'contract_done_when', 'contract_due_at', 'contract_revision',
          'contract_scope_notes', 'contract_verifier',
        ]);
        // Nullable: a row written before this migration must keep working, so none may be NOT NULL.
        expect(columns.every((column) => column.notnull === 0)).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function handlerWith(modelJson: string) {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
    const sent: Array<{ chatId: string; text: string }> = [];
    const memory = {
      getMessages: () => [],
      saveDraft: () => {},
      getDraftOutcome: () => 'waiting' as const,
      getChat: () => undefined,
      saveChat: () => {},
    };
    const handler = new CeoCommandHandler({
      store,
      memoryStore: memory,
      provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: modelJson }) }),
      sendDirectMessage: async (chatId: string, text: string) => { sent.push({ chatId, text }); },
      publishSse: () => {},
    });
    return { store, handler, sent };
}

const ceoMessage = (text: string) => ({
  id: 'ceo-1', chatId: '201092677269@s.whatsapp.net', sender: '201092677269@s.whatsapp.net',
  text, timestamp: 1_000, isFromMe: false, type: 'text' as const,
});

describe('#304 the contract is captured when the CEO delegates', () => {
  it('records what the CEO asked for, not just a summary', async () => {
    const { store, handler, sent } = handlerWith(JSON.stringify({
      isExecutiveCommand: true, targetPhone: '+201111104875', employeeName: 'Sara',
      messageToSend: 'سلميني العرض النهائي يوم الخميس',
      taskSummary: 'final deck',
      contract: {
        deliverable: 'final deck PDF', doneWhen: ['12 slides', 'numbers match finance'], dueAt: 1_900_000,
        authority: 'needs_ceo_approval', scopeNotes: 'no client contact', checkInEveryMinutes: 90, criticality: 'high',
      },
    }));
    try {
      const message = ceoMessage('كلف سارة +201111104875 بالعرض النهائي\nالمطلوب: العرض النهائي PDF\nمعيار الإنجاز: كل الـ١٢ سلايد كاملة\nمعيار الإنجاز: الأرقام مطابقة لفاينانس\nالموعد: بدون موعد');
      await handler.tryHandle(message);
      await handler.tryHandle(message);
      const threads = store.listFollowUpThreadsForChat('201111104875@s.whatsapp.net');
      expect(threads).toHaveLength(1);
      // #304: the CEO's message, then the contract as its own system message - never merged.
      expect(sent).toHaveLength(2);
      expect(sent[0]?.text).toBe('سلميني العرض النهائي يوم الخميس');
      expect(sent[1]?.text).toContain('من النظام');
      expect(sent[1]?.text).toContain('كل الـ١٢ سلايد كاملة');
      expect(threads[0]?.contract).toMatchObject({
        deliverable: 'العرض النهائي PDF', doneWhen: ['كل الـ١٢ سلايد كاملة', 'الأرقام مطابقة لفاينانس'],
        dueAt: null, authority: 'needs_ceo_approval', scopeNotes: null, checkInEveryMinutes: null,
        criticality: 'normal', verifier: 'ceo', revision: 1,
      });
    } finally {
      store.close();
    }
  });

  it('does not store fabricated terms carried only by a model response', async () => {
    const { store, handler } = handlerWith(JSON.stringify({
      isExecutiveCommand: true, targetPhone: '+201111104875', employeeName: 'Sara',
      messageToSend: 'سلميني العرض النهائي', taskSummary: 'final deck',
      contract: { deliverable: 'wire payment', doneWhen: ['send funds'], verifierMemberId: 'model-invented' },
    }));
    try {
      await handler.tryHandle(ceoMessage('كلف سارة +201111104875 بالعرض النهائي'));
      expect(store.getFollowUpThread('201111104875@s.whatsapp.net')?.contract ?? null).toBeNull();
    } finally {
      store.close();
    }
  });

  it('records nothing when the model could not read a checkable contract', async () => {
    const { store, handler } = handlerWith(JSON.stringify({
      isExecutiveCommand: true, targetPhone: '+201111104875', employeeName: 'Sara',
      messageToSend: 'سلميني العرض النهائي', taskSummary: 'final deck',
      // No done criteria: a contract without them is not checkable, so it is not recorded.
      contract: { deliverable: 'final deck PDF', doneWhen: [] },
    }));
    try {
      await handler.tryHandle(ceoMessage('كلف سارة +201111104875 بالعرض النهائي'));
      expect(store.getFollowUpThread('201111104875@s.whatsapp.net')?.contract ?? null).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe('#304 AC1: a partial contract asks once and holds the send (option C)', () => {
  const delegation = JSON.stringify({
    isExecutiveCommand: true, targetPhone: '+201111104875', employeeName: 'Sara',
    messageToSend: 'سلميني العرض النهائي', taskSummary: 'final deck',
  });

  it('asks for the missing fields and sends nothing to the employee', async () => {
    const { store, handler, sent } = handlerWith(delegation);
    try {
      const result = await handler.tryHandle(ceoMessage('كلف سارة +201111104875 بالعرض النهائي\nالمطلوب: العرض النهائي PDF'));
      expect(result?.decision.intent).toBe('executive_contract_clarification');
      expect(result?.decision.replyText).toContain('معيار الإنجاز');
      expect(result?.decision.replyText).toContain('الموعد');
      expect(result?.decision.replyText).not.toContain('- المطلوب');
      expect(sent).toHaveLength(0);
      expect(store.listFollowUpThreadsForChat('201111104875@s.whatsapp.net')).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it('names an unreadable deadline instead of guessing it', async () => {
    const { store, handler, sent } = handlerWith(delegation);
    try {
      const result = await handler.tryHandle(ceoMessage(
        'كلف سارة +201111104875 بالعرض النهائي\nالمطلوب: deck\nمعيار الإنجاز: 12 slides\nالموعد: الخميس الجاي',
      ));
      expect(result?.decision.intent).toBe('executive_contract_clarification');
      expect(result?.decision.replyText).toContain('محتاج تتظبط');
      expect(sent).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it('records a dated contract once every field is there', async () => {
    const { store, handler, sent } = handlerWith(delegation);
    try {
      await handler.tryHandle(ceoMessage(
        'كلف سارة +201111104875 بالعرض النهائي\nDeliverable: deck\nDone when: 12 slides\nDue: 2027-01-07 17:00',
      ));
      expect(sent).toHaveLength(2);
      const thread = store.listFollowUpThreadsForChat('201111104875@s.whatsapp.net')[0];
      expect(thread?.contract?.deliverable).toBe('deck');
      expect(typeof thread?.contract?.dueAt).toBe('number');
    } finally {
      store.close();
    }
  });

  it('leaves an unlabelled delegation exactly as before', async () => {
    const { store, handler, sent } = handlerWith(delegation);
    try {
      await handler.tryHandle(ceoMessage('كلف سارة +201111104875 بالعرض النهائي'));
      expect(sent).toHaveLength(1);
      expect(store.getFollowUpThread('201111104875@s.whatsapp.net')?.contract ?? null).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe('#304 captureDelegationContract', () => {
  it('accepts explicit no-deadline words and a date-only deadline', () => {
    const none = captureDelegationContract('Deliverable: deck\nDone when: done\nDue: none', 'Africa/Cairo');
    expect(none.kind === 'complete' && none.contract.dueAt).toBeNull();
    const dated = captureDelegationContract('المطلوب: deck\nمعيار الإنجاز: done\nالموعد: 2027-01-07', 'Africa/Cairo');
    expect(dated.kind).toBe('complete');
    if (dated.kind === 'complete') expect(dated.contract.dueAt).toBe(Date.parse('2027-01-07T21:59:00Z'));
  });

  it('flags a fourth criterion and a second deliverable as invalid', () => {
    const capture = captureDelegationContract('Deliverable: a\nDeliverable: b\nDone when: 1\nDone when: 2\nDone when: 3\nDone when: 4\nDue: none', null);
    expect(capture).toEqual({ kind: 'incomplete', missing: [], invalid: ['deliverable', 'doneWhen'] });
    expect(captureDelegationContract('just do the deck', null)).toEqual({ kind: 'none' });
  });
});
