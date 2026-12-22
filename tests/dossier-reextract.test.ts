import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { DossierReextractionService } from '../src/domain/dossier-reextract';
import {
  EVENT_CATALOG,
  isCatalogEvent,
  mapDossierFactReextracted,
  mapDossierFactRetracted,
  validateCatalogData,
} from '../src/domain/event-catalog';
import type { ChatMessage } from '../src/domain/types';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const CHAT = '201001234567@s.whatsapp.net';
const T0 = 1_700_000_000_000;

function msg(id: string, text: string, at = T0): ChatMessage {
  return {
    id, chatId: CHAT, sender: CHAT, text, timestamp: at, isFromMe: false, type: 'text',
  };
}

function memoryStore(): MemoryStore {
  return new MemoryStore({ dbPath: ':memory:' });
}

/** A dossier row as a pre-#625 build wrote it: texts only, meta columns NULL. */
function legacyMemoryStore(): { memory: MemoryStore; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'wa-dossier-legacy-'));
  const dbPath = join(dir, 'legacy.db');
  const memory = new MemoryStore({ dbPath });
  memory.saveDossier({
    chatId: CHAT, name: 'Legacy', stage: 'lead',
    facts: ['Prefers morning calls'], commitments: [], updatedAt: T0,
  });
  const raw = new Database(dbPath);
  raw.run('UPDATE contact_dossiers SET facts_meta_json = NULL, commitments_meta_json = NULL WHERE chat_id = ?', [CHAT]);
  raw.close();
  return { memory, cleanup: () => { rmSync(dir, { recursive: true, force: true }); } };
}

describe('#625 dossier fact provenance', () => {
  it('stamps extraction sources and merges support across messages', () => {
    const memory = memoryStore();
    memory.updateDossierExtracts(CHAT, { facts: ['Budget is 40k EGP'], sourceMessageIds: ['m-1'] });
    memory.updateDossierExtracts(CHAT, { facts: ['Budget is 40k EGP'], sourceMessageIds: ['m-2'] });
    const dossier = memory.getDossier(CHAT);
    expect(dossier?.facts).toEqual(['Budget is 40k EGP']);
    expect(dossier?.factRecords).toHaveLength(1);
    expect(dossier?.factRecords?.[0]).toMatchObject({
      text: 'Budget is 40k EGP', provenance: 'extraction', status: 'active',
      sourceMessageIds: ['m-1', 'm-2'],
    });
  });

  it('operator facts carry operator provenance and no message sources', () => {
    const memory = memoryStore();
    memory.addFactToDossier(CHAT, 'VIP customer');
    const record = memory.getDossier(CHAT)?.factRecords?.[0];
    expect(record).toMatchObject({ provenance: 'operator', status: 'active', sourceMessageIds: [] });
  });

  it('legacy facts without provenance surface as unknown, still active', () => {
    const { memory, cleanup } = legacyMemoryStore();
    try {
      const record = memory.getDossier(CHAT)?.factRecords?.[0];
      expect(record).toMatchObject({ provenance: 'unknown', status: 'active', sourceMessageIds: [] });
      expect(memory.getDossier(CHAT)?.facts).toEqual(['Prefers morning calls']);
    } finally { cleanup(); }
  });
});

describe('#625 dossier correction handling', () => {
  it('an edit stales a sole-source fact and excludes it from the active projection', () => {
    const memory = memoryStore();
    memory.updateDossierExtracts(CHAT, { facts: ['Budget is 40k EGP'], sourceMessageIds: ['m-1'] });
    const outcome = memory.applyDossierCorrection(CHAT, 'm-1', 'edit', T0 + 1000);
    expect(outcome.staled.map((r) => r.record.text)).toEqual(['Budget is 40k EGP']);
    const dossier = memory.getDossier(CHAT);
    expect(dossier?.facts).toEqual([]);
    expect(dossier?.factRecords?.[0]).toMatchObject({ status: 'stale', staleSince: T0 + 1000 });
  });

  it('a delete retracts a sole-source fact with a tombstone reason', () => {
    const memory = memoryStore();
    memory.updateDossierExtracts(CHAT, { facts: ['Phone is 0100'], sourceMessageIds: ['m-1'] });
    const outcome = memory.applyDossierCorrection(CHAT, 'm-1', 'delete', T0 + 1000);
    expect(outcome.retracted).toHaveLength(1);
    const record = memory.getDossier(CHAT)?.factRecords?.[0];
    expect(record).toMatchObject({ status: 'retracted', retractReason: 'source_deleted', retractedAt: T0 + 1000 });
    expect(memory.getDossier(CHAT)?.facts).toEqual([]);
  });

  it('a delete keeps a multi-source fact alive on its remaining source', () => {
    const memory = memoryStore();
    memory.updateDossierExtracts(CHAT, { facts: ['Budget is 40k EGP'], sourceMessageIds: ['m-1', 'm-2'] });
    const outcome = memory.applyDossierCorrection(CHAT, 'm-1', 'delete', T0 + 1000);
    expect(outcome.retracted).toHaveLength(0);
    expect(outcome.surviving).toHaveLength(1);
    const record = memory.getDossier(CHAT)?.factRecords?.[0];
    expect(record).toMatchObject({ status: 'active', sourceMessageIds: ['m-2'] });
    expect(memory.getDossier(CHAT)?.facts).toEqual(['Budget is 40k EGP']);
  });

  it('operator facts are immune to message corrections', () => {
    const memory = memoryStore();
    memory.addFactToDossier(CHAT, 'VIP customer');
    const outcome = memory.applyDossierCorrection(CHAT, 'm-1', 'delete', T0 + 1000);
    expect(outcome.changed).toBe(false);
    expect(memory.getDossier(CHAT)?.facts).toEqual(['VIP customer']);
  });

  it('unknown-provenance facts stale on any correction in the chat', () => {
    const { memory, cleanup } = legacyMemoryStore();
    try {
      const outcome = memory.applyDossierCorrection(CHAT, 'm-9', 'edit', T0 + 1000);
      expect(outcome.staled).toHaveLength(1);
      expect(memory.getDossier(CHAT)?.facts).toEqual([]);
    } finally { cleanup(); }
  });

  it('corrections are idempotent', () => {
    const memory = memoryStore();
    memory.updateDossierExtracts(CHAT, { facts: ['Phone is 0100'], sourceMessageIds: ['m-1'] });
    memory.applyDossierCorrection(CHAT, 'm-1', 'delete', T0 + 1000);
    const again = memory.applyDossierCorrection(CHAT, 'm-1', 'delete', T0 + 2000);
    expect(again.changed).toBe(false);
    expect(memory.getDossier(CHAT)?.factRecords?.[0]?.retractedAt).toBe(T0 + 1000);
  });

  it('commitments follow the same lifecycle as facts', () => {
    const memory = memoryStore();
    memory.updateDossierExtracts(CHAT, { commitments: ['Call back tomorrow'], sourceMessageIds: ['m-1'] });
    memory.applyDossierCorrection(CHAT, 'm-1', 'delete', T0 + 1000);
    expect(memory.getDossier(CHAT)?.commitments).toEqual([]);
    expect(memory.getDossier(CHAT)?.commitmentRecords?.[0]).toMatchObject({ status: 'retracted' });
  });
});

describe('#625 re-extraction resolution', () => {
  it('re-extracts a replacement fact and supersedes the stale one', () => {
    const memory = memoryStore();
    memory.updateDossierExtracts(CHAT, { facts: ['Budget is 40k EGP'], sourceMessageIds: ['m-1'] });
    memory.applyDossierCorrection(CHAT, 'm-1', 'edit', T0 + 1000);
    const resolved = memory.resolveDossierReextraction(CHAT, {
      facts: [{ text: 'Budget is 60k EGP', sourceMessageIds: ['m-1'] }],
      commitments: [], now: T0 + 2000,
    });
    expect(resolved.added).toHaveLength(1);
    const records = memory.getDossier(CHAT)?.factRecords ?? [];
    const old = records.find((r) => r.text === 'Budget is 40k EGP');
    const fresh = records.find((r) => r.text === 'Budget is 60k EGP');
    expect(old?.status).toBe('superseded');
    expect(old?.supersededById).toBeDefined();
    expect(old?.supersededById).toBe(fresh?.id ?? '');
    expect(fresh).toMatchObject({ status: 'active', sourceMessageIds: ['m-1'] });
    expect(memory.getDossier(CHAT)?.facts).toEqual(['Budget is 60k EGP']);
  });

  it('reactivates a stale fact the corrected text still supports', () => {
    const memory = memoryStore();
    memory.updateDossierExtracts(CHAT, { facts: ['Budget is 40k EGP'], sourceMessageIds: ['m-1'] });
    memory.applyDossierCorrection(CHAT, 'm-1', 'edit', T0 + 1000);
    const resolved = memory.resolveDossierReextraction(CHAT, {
      facts: [{ text: 'Budget is 40k EGP', sourceMessageIds: ['m-1'] }],
      commitments: [], now: T0 + 2000,
    });
    expect(resolved.reactivated).toHaveLength(1);
    expect(memory.getDossier(CHAT)?.factRecords?.[0]?.status).toBe('active');
    expect(memory.getDossier(CHAT)?.factRecords?.[0]?.staleSince).toBeUndefined();
    expect(memory.getDossier(CHAT)?.facts).toEqual(['Budget is 40k EGP']);
  });

  it('retracts a stale fact whose support vanished', () => {
    const memory = memoryStore();
    memory.updateDossierExtracts(CHAT, { facts: ['Budget is 40k EGP'], sourceMessageIds: ['m-1'] });
    memory.applyDossierCorrection(CHAT, 'm-1', 'edit', T0 + 1000);
    const resolved = memory.resolveDossierReextraction(CHAT, { facts: [], commitments: [], now: T0 + 2000 });
    expect(resolved.retracted).toHaveLength(1);
    expect(memory.getDossier(CHAT)?.factRecords?.[0]).toMatchObject({
      status: 'retracted', retractReason: 'support_vanished',
    });
  });

  it('writes an audit trail for every transition', () => {
    const memory = memoryStore();
    memory.updateDossierExtracts(CHAT, { facts: ['Budget is 40k EGP'], sourceMessageIds: ['m-1'] });
    memory.applyDossierCorrection(CHAT, 'm-1', 'edit', T0 + 1000);
    memory.resolveDossierReextraction(CHAT, { facts: [], commitments: [], now: T0 + 2000 });
    const audit = memory.getDossierFactAudit(CHAT);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['staled', 'retracted']));
    expect(JSON.stringify(audit)).not.toContain('Budget is 40k');
  });
});

describe('#625 re-extraction service', () => {
  it('coalesces an edit storm into one extractor run over corrected text', async () => {
    const memory = memoryStore();
    memory.addMessage(msg('m-1', 'budget 40k'));
    memory.updateDossierExtracts(CHAT, { facts: ['Budget is 40k EGP'], sourceMessageIds: ['m-1'] });
    let calls = 0;
    let seenTexts: string[] = [];
    const service = new DossierReextractionService({
      memoryStore: memory,
      extract: async (input) => {
        calls += 1;
        seenTexts = input.messages.map((m) => m.text);
        return { facts: [{ text: 'Budget is 60k EGP', sourceMessageIds: ['m-1'] }], commitments: [] };
      },
      schedule: () => undefined,
    });
    for (let i = 0; i < 5; i += 1) {
      service.handleCorrection({ chatId: CHAT, messageId: 'm-1', kind: 'edit', correctedText: 'budget 60k', at: T0 + i });
    }
    await service.flush(CHAT);
    expect(calls).toBe(1);
    expect(seenTexts).toContain('budget 60k');
    expect(seenTexts).not.toContain('budget 40k');
    expect(memory.getDossier(CHAT)?.facts).toEqual(['Budget is 60k EGP']);
  });

  it('excludes deleted messages from the re-extraction window', async () => {
    const memory = memoryStore();
    memory.addMessage(msg('m-1', 'secret discount code'));
    memory.addMessage(msg('m-2', 'hello', T0 + 1));
    memory.updateDossierExtracts(CHAT, { facts: ['Has discount code'], sourceMessageIds: ['m-1'] });
    let seenTexts: string[] = [];
    const service = new DossierReextractionService({
      memoryStore: memory,
      extract: async (input) => {
        seenTexts = input.messages.map((m) => m.text);
        return { facts: [], commitments: [] };
      },
      schedule: () => undefined,
    });
    service.handleCorrection({ chatId: CHAT, messageId: 'm-1', kind: 'delete', at: T0 + 1000 });
    await service.flush(CHAT);
    expect(seenTexts).not.toContain('secret discount code');
    expect(memory.getDossier(CHAT)?.facts).toEqual([]);
  });

  it('keeps facts stale (fail safe) when the extractor fails, with bounded retries', async () => {
    const memory = memoryStore();
    memory.addMessage(msg('m-1', 'budget 40k'));
    memory.updateDossierExtracts(CHAT, { facts: ['Budget is 40k EGP'], sourceMessageIds: ['m-1'] });
    let calls = 0;
    const service = new DossierReextractionService({
      memoryStore: memory,
      extract: async () => { calls += 1; throw new Error('model down'); },
      schedule: () => undefined,
      maxAttempts: 3,
    });
    service.handleCorrection({ chatId: CHAT, messageId: 'm-1', kind: 'edit', correctedText: 'budget 60k', at: T0 });
    await service.flush(CHAT);
    expect(calls).toBe(3);
    expect(memory.getDossier(CHAT)?.factRecords?.[0]?.status).toBe('stale');
    expect(memory.getDossier(CHAT)?.facts).toEqual([]);
    expect(service.pendingChats()).toEqual([]);
  });

  it('retracts enterprise memories sourced from a deleted message', async () => {
    const memory = memoryStore();
    memory.addMessage(msg('m-1', 'my budget is 40k'));
    await memory.consolidateMemory({
      brandId: 'default', scope: 'contact', scopeId: CHAT, actorId: CHAT, role: 'user',
      text: 'Budget is 40k EGP', category: 'fact', sourceMessageId: 'm-1',
    });
    const service = new DossierReextractionService({
      memoryStore: memory,
      extract: async () => ({ facts: [], commitments: [] }),
      schedule: () => undefined,
    });
    service.handleCorrection({ chatId: CHAT, messageId: 'm-1', kind: 'delete', at: T0 + 1000 });
    const remaining = memory.getEnterpriseMemories({ brandId: 'default', scope: 'contact', scopeId: CHAT });
    expect(remaining.map((r) => r.text)).not.toContain('Budget is 40k EGP');
  });
});

describe('#625 catalog events', () => {
  it('defines dossier fact events that never carry fact text', () => {
    expect(isCatalogEvent('dossier.fact_retracted')).toBe(true);
    expect(isCatalogEvent('dossier.fact_reextracted')).toBe(true);
    const retracted = mapDossierFactRetracted({
      chatId: CHAT, recordId: 'fact-1', kind: 'fact', reason: 'source_deleted', sourceMessageId: 'm-1',
    });
    expect(retracted.event).toBe('dossier.fact_retracted');
    expect(JSON.stringify(retracted.data)).not.toContain('Budget');
    expect(validateCatalogData('dossier.fact_retracted', retracted.data)).toEqual({ ok: true });
    const reextracted = mapDossierFactReextracted({
      chatId: CHAT, reactivated: 1, retracted: 1, added: 1, triggerMessageId: 'm-1',
    });
    expect(validateCatalogData('dossier.fact_reextracted', reextracted.data)).toEqual({ ok: true });
    for (const entry of EVENT_CATALOG.filter((e) => e.name.startsWith('dossier.'))) {
      expect(entry.fields.map((f) => f.name)).not.toContain('text');
    }
  });
});


describe('#625 model context safety', () => {
  it('never injects a stale fact as current truth after its source is edited', async () => {
    const memory = memoryStore();
    memory.addMessage(msg('m-1', 'my budget is 40k'));
    memory.updateDossierExtracts(CHAT, { facts: ['Budget is 40k EGP'], sourceMessageIds: ['m-1'] });
    memory.applyDossierCorrection(CHAT, 'm-1', 'edit', T0 + 1000);

    let promptSeen = '';
    const gemini = new GeminiClient({ apiKey: 'test-key' });
    gemini.generateContent = async (contents) => {
      promptSeen = JSON.stringify(contents);
      return {
        text: JSON.stringify({
          action: 'reply', intent: 'greeting', replyText: 'تمام',
          reasoning: 'ack', confidence: 0.9,
        }),
      };
    };
    const agent = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory);
    await agent.processInboundMessage(msg('m-2', 'hello again', T0 + 2000));
    expect(promptSeen).not.toContain('Budget is 40k EGP');
    expect(promptSeen).toContain('قيد إعادة التحقق');
  });

  it('stamps turn extractions with the focal and window message ids', async () => {
    const memory = memoryStore();
    memory.addMessage(msg('m-1', 'my budget is 40k'));
    const gemini = new GeminiClient({ apiKey: 'test-key' });
    gemini.generateContent = async () => ({
      text: JSON.stringify({
        action: 'reply', intent: 'pricing', replyText: 'تمام',
        reasoning: 'ack', confidence: 0.9,
        extractedFacts: ['Budget is 40k EGP'],
      }),
    });
    const agent = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory);
    await agent.processInboundMessage(msg('m-2', 'my budget is 40k', T0 + 1000));
    const record = memory.getDossier(CHAT)?.factRecords?.find((r) => r.text === 'Budget is 40k EGP');
    expect(record?.provenance).toBe('extraction');
    expect(record?.sourceMessageIds).toContain('m-2');
    expect(record?.sourceMessageIds).toContain('m-1');
  });
});


describe('#625 operator replace path', () => {
  it('PUT-style save with a replaced fact list retracts removed facts and keeps kept provenance', () => {
    const memory = memoryStore();
    memory.updateDossierExtracts(CHAT, { facts: ['Budget is 40k EGP', 'Prefers calls'], sourceMessageIds: ['m-1'] });
    const current = memory.getDossier(CHAT);
    if (!current) throw new Error('dossier missing');
    const { factRecords: _dropped, ...putBody } = current;
    memory.saveDossier({ ...putBody, facts: ['Budget is 40k EGP', 'VIP'], updatedAt: T0 + 5000 });
    const after = memory.getDossier(CHAT);
    expect(after?.facts).toEqual(['Budget is 40k EGP', 'VIP']);
    const kept = after?.factRecords?.find((r) => r.text === 'Budget is 40k EGP');
    expect(kept).toMatchObject({ provenance: 'extraction', sourceMessageIds: ['m-1'], status: 'active' });
    const removed = after?.factRecords?.find((r) => r.text === 'Prefers calls');
    expect(removed).toMatchObject({ status: 'retracted', retractReason: 'operator' });
    const added = after?.factRecords?.find((r) => r.text === 'VIP');
    expect(added).toMatchObject({ provenance: 'operator', status: 'active' });
  });
});
