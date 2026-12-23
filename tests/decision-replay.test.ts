import { afterEach, describe, expect, it } from 'bun:test';
import { buildModeratorEnvelope, verifyEnvelope } from '../src/ai/decision-envelope';
import { createReplayFence, parseReplayCandidate, replayEnvelope, type CandidateConfig } from '../src/ai/decision-replay';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import type { AgentDecision, ChatMessage } from '../src/domain/types';

/** #214 slice 2 / AC-19: replay cannot send or write, missing evidence is incomplete, the original is unchanged. */
const CHAT = '201000000214@s.whatsapp.net';
const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const message = (text: string, id = 'm-214'): ChatMessage => ({
  id, chatId: CHAT, sender: CHAT, text, timestamp: 1_760_000_000_000, isFromMe: false, type: 'text',
});

const decision = (over: Partial<AgentDecision> = {}): AgentDecision => ({
  action: 'reply', intent: 'price_question', replyText: 'السعر 250 جنيه', reasoning: 'r', confidence: 0.9,
  simulatedDelayMs: 0,
  modelRouting: { selectedModel: 'gemini-4-argon', tier: 'standard', confidence: 0.8, routerLatencyMs: 3, reason: 'test' },
  promptStamp: { hash: 'h1', layers: [{ layer: 'tenant', versionId: 'pv-1', version: 3 }] },
  rulesInjected: ['rule-price', 'rule-tone'],
  externalToolCalls: [{
    namespacedName: 'crm__lookup', serverName: 'crm', rawToolName: 'lookup', args: {},
    risk: 'readOnly', decision: 'execute', ok: true, durationMs: 12,
  }],
  ...over,
});

const candidate: CandidateConfig = { id: 'prompt-v4', version: 1, model: 'gemini-4-xenon', rules: ['rule-price', 'rule-short'], promptStampHash: 'h2' };
const TEXT = 'بكام الشنطة الحمرا؟';
const reads = (text: string | undefined) => () => text;

describe('decision replay (#214 slice 2)', () => {
  it('without a model re-run, compares the candidate\'s versions and reports the original\'s would-have effects', async () => {
    const envelope = buildModeratorEnvelope(message(TEXT), decision(), 1_000);
    const report = await replayEnvelope(envelope, { candidate, readInput: reads(TEXT) });
    expect(report.status).toBe('complete');
    expect(report.originalIntact).toBe(true);
    expect(report.candidate).toEqual({ id: 'prompt-v4', version: 1 });
    expect(report.configDelta).toEqual({
      model: { original: 'gemini-4-argon', candidate: 'gemini-4-xenon' },
      rules: { added: ['rule-short'], removed: ['rule-tone'] },
      promptStamp: { original: 'h1', candidate: 'h2' },
    });
    expect(report.originalEffects).toEqual([
      { kind: 'call_tool', name: 'crm__lookup', decision: 'execute' },
      { kind: 'send_reply', replyHash: envelope.verdict.replyHash ?? '', replyLength: 'السعر 250 جنيه'.length, interactive: false },
    ]);
    expect(report.rerun).toBeUndefined();
    expect(report.realEffects).toBe(0);
    // The report carries no customer text and no reply text. The reply is checked by its words,
    // not by the bare "250", which a random envelope id or hash can contain.
    expect(JSON.stringify(report)).not.toContain('الشنطة');
    expect(JSON.stringify(report)).not.toContain('السعر 250 جنيه');
    expect(JSON.stringify(report)).not.toContain('جنيه');
  });

  it('marks a missing or edited input incomplete and never re-runs it', async () => {
    let reruns = 0;
    const rerun = async () => { reruns += 1; return decision(); };
    const envelope = buildModeratorEnvelope(message(TEXT), decision(), 1_000);
    const gone = await replayEnvelope(envelope, { candidate, readInput: reads(undefined), allowModelRerun: true, rerun });
    expect(gone.status).toBe('incomplete');
    expect(gone.missing).toEqual(['input_missing']);
    const edited = await replayEnvelope(envelope, { candidate, readInput: reads(TEXT + ' (edited)'), allowModelRerun: true, rerun });
    expect(edited.missing).toEqual(['input_changed']);
    const partial = buildModeratorEnvelope(message(TEXT), decision({ modelRouting: undefined }), 1_000);
    const noModel = await replayEnvelope(partial, { candidate, readInput: reads(TEXT), allowModelRerun: true, rerun });
    expect(noModel.missing).toEqual(['model']);
    expect(reruns).toBe(0);
  });

  it('refuses a tampered envelope and reports it as tampered', async () => {
    const envelope = buildModeratorEnvelope(message(TEXT), decision(), 1_000);
    const tampered = { ...envelope, verdict: { ...envelope.verdict, action: 'escalate' } };
    let reruns = 0;
    const report = await replayEnvelope(tampered, {
      candidate, readInput: reads(TEXT), allowModelRerun: true, rerun: async () => { reruns += 1; return decision(); },
    });
    expect(report.status).toBe('tampered');
    expect(report.originalIntact).toBe(false);
    expect(reruns).toBe(0);
  });

  it('model re-runs are off by default, even when a re-run is supplied', async () => {
    let reruns = 0;
    const envelope = buildModeratorEnvelope(message(TEXT), decision(), 1_000);
    const report = await replayEnvelope(envelope, { candidate, readInput: reads(TEXT), rerun: async () => { reruns += 1; return decision(); } });
    expect(report.rerun).toBeUndefined();
    expect(reruns).toBe(0);
  });

  it('an allowed re-run gets only fenced ports: nothing reaches the real store or sender', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memoryStore);
    memoryStore.saveChat({ id: CHAT, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    memoryStore.addMessage(message(TEXT));
    const envelopes = memoryStore.getDecisionEnvelopeStore();
    const envelope = buildModeratorEnvelope(message(TEXT), decision(), 1_000);
    envelopes.append(envelope);
    let realSends = 0;
    const sender = { sendText: async () => { realSends += 1; return { messageId: 'x' }; } };
    const messagesBefore = memoryStore.getMessages(CHAT).length;
    const report = await replayEnvelope(envelope, {
      candidate,
      readInput: (chatId, messageId) => memoryStore.getMessage(chatId, messageId)?.text,
      allowModelRerun: true,
      rerun: async ({ fence, inputText }) => {
        expect(inputText).toBe(TEXT);
        const fencedSender = fence.guard(sender, 'sender');
        const fencedStore = fence.guard(memoryStore, 'memoryStore');
        await fencedSender.sendText();
        fencedStore.addMessage(message('should never land', 'm-replay'));
        return decision({ action: 'human', replyText: 'هحولك لزميل', externalToolCalls: [] });
      },
    });
    expect(realSends).toBe(0);
    expect(memoryStore.getMessages(CHAT).length).toBe(messagesBefore);
    expect(memoryStore.getMessage(CHAT, 'm-replay')).toBeUndefined();
    expect(report.rerun?.verdictChanged).toBe(true);
    expect(report.rerun?.changes).toEqual(['action', 'reply']);
    expect(report.rerun?.effects).toContainEqual({ kind: 'fenced_call', port: 'sender', method: 'sendText' });
    expect(report.rerun?.effects).toContainEqual({ kind: 'fenced_call', port: 'memoryStore', method: 'addMessage' });
    // The original envelope is unchanged in storage and still verifies; the replay added no envelope.
    const stored = envelopes.get(envelope.id);
    expect(stored).toEqual(envelope);
    expect(stored && verifyEnvelope(stored)).toBe(true);
    expect(envelopes.listForChat(CHAT).length).toBe(1);
  });

  it('a fence records property writes and never forwards them', () => {
    const fence = createReplayFence();
    const target = { flag: false };
    const guarded = fence.guard(target, 'settings');
    guarded.flag = true;
    expect(target.flag).toBe(false);
    expect(fence.calls).toEqual([{ port: 'settings', method: 'set' }]);
  });

  it('refuses an unnamed or unversioned candidate', async () => {
    const envelope = buildModeratorEnvelope(message(TEXT), decision(), 1_000);
    for (const bad of [{ id: '', version: 1 }, { id: 'ok', version: 0 }, { id: 'has space', version: 1 }]) {
      const outcome = await replayEnvelope(envelope, { candidate: bad, readInput: reads(TEXT) }).then(() => 'ran', (error: unknown) => String(error));
      expect(outcome).toContain('candidate');
    }
  });
  it('owner API lists envelopes with completeness and replays one read-only, model re-run off', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memoryStore);
    memoryStore.saveChat({ id: CHAT, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    memoryStore.addMessage(message(TEXT));
    const envelope = buildModeratorEnvelope(message(TEXT), decision(), 1_000);
    memoryStore.getDecisionEnvelopeStore().append(envelope);
    const server = createApiServer({
      memoryStore,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      sse: new SSEBroadcaster(),
    });
    expect((await server.request('/api/decision-envelopes')).status).toBe(400);
    const listed = await server.request(`/api/decision-envelopes?chatId=${encodeURIComponent(CHAT)}`);
    expect(listed.status).toBe(200);
    const listBody: unknown = await listed.json();
    expect(listBody).toMatchObject({ envelopes: [{ id: envelope.id, intact: true, completeness: { complete: true, missing: [] } }] });
    expect(JSON.stringify(listBody)).not.toContain('الشنطة');

    const replay = (id: string, body: unknown) => server.request(`/api/decision-envelopes/${id}/replay`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    expect((await replay('missing', { candidate })).status).toBe(404);
    expect((await replay(envelope.id, {})).status).toBe(400);
    expect((await replay(envelope.id, { candidate: { id: 'x', version: 1, rules: [1] } })).status).toBe(400);
    const replayed = await replay(envelope.id, { candidate, allowModelRerun: true });
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toMatchObject({ modelRerun: 'off', replay: { status: 'complete', realEffects: 0, configDelta: { model: { candidate: 'gemini-4-xenon' } } } });
    expect(memoryStore.getDecisionEnvelopeStore().listForChat(CHAT).length).toBe(1);
  });

  it('parses only well-formed candidates from untrusted input', () => {
    expect(parseReplayCandidate({ id: 'c1', version: 2, rules: ['a'], model: 'm' })).toEqual({ id: 'c1', version: 2, rules: ['a'], model: 'm' });
    for (const bad of [null, [], 'c1', { id: 'c1' }, { id: 'c1', version: 1.5 }, { id: 'c1', version: 1, model: 3 }, { id: 'c1', version: 1, rules: 'a' }]) {
      expect(parseReplayCandidate(bad)).toBeUndefined();
    }
  });
});
