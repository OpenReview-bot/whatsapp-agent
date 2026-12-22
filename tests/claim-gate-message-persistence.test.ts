import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/domain/db';
import { attachClaimGateTraces } from '../src/domain/rule-trace-pairing';
import { summarizeClaimGate } from '../src/domain/commercial-claims';
import { readSchemaVersions } from '../src/persistence/sqlite/migrations';
import type { ChatMessage, ClaimGateTrace } from '../src/domain/types';

// #320 remainder: the claim-gate verdict travels with the sent message, not only the draft.
// A trace is stored per turn keyed by the inbound message (like rule traces), paired onto the
// outbound reply at read time, and erased with the chat.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempStore(): { store: SqliteStore; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'claim-gate-msg-'));
  dirs.push(dir);
  const path = join(dir, 'store.sqlite');
  return { store: new SqliteStore({ dbPath: path }), path };
}

const verifiedTrace: ClaimGateTrace = {
  claims: ['500 EGP', '10%'],
  unverified: [],
  evidence: ['catalog:SKU-1'],
  records: [
    { claim: '500 EGP', kind: 'amount', value: 500, currency: 'EGP', verdict: 'verified', source: 'catalog:SKU-1' },
    { claim: '10%', kind: 'percent', value: 10, verdict: 'verified', source: 'bundle:SKU-1+SKU-2' },
  ],
};

const blockedTrace: ClaimGateTrace = {
  claims: ['3000 EGP', 'ضمان'],
  unverified: ['3000 EGP'],
  evidence: ['catalog:SKU-1'],
  records: [
    { claim: '3000 EGP', kind: 'amount', value: 3000, currency: 'EGP', verdict: 'unverified' },
    { claim: 'ضمان', kind: 'commitment', verdict: 'verified', source: 'brandbrain:faq@v3' },
  ],
};

function msg(id: string, isFromMe: boolean, replyToId?: string): ChatMessage {
  return {
    id, chatId: 'chat-a', sender: isFromMe ? 'me' : 'customer', text: id,
    timestamp: 1000, isFromMe, type: 'text', ...(replyToId ? { replyToId } : {}),
  };
}

describe('claim-gate message persistence (#320)', () => {
  it('round-trips a verified trace and a blocked trace per chat', () => {
    const { store } = tempStore();
    store.saveClaimGateTrace({ chatId: 'chat-a', inboundMessageId: 'in1', trace: verifiedTrace, createdAt: 1000 });
    store.saveClaimGateTrace({ chatId: 'chat-a', inboundMessageId: 'in2', trace: blockedTrace, createdAt: 2000 });
    store.saveClaimGateTrace({ chatId: 'chat-b', inboundMessageId: 'in9', trace: verifiedTrace, createdAt: 1000 });
    const traces = store.getClaimGateTraces('chat-a');
    expect(traces.get('in1')).toEqual(verifiedTrace);
    // A blocked claim persists too: the owner approving the held draft later still sees why it held.
    expect(traces.get('in2')?.unverified).toEqual(['3000 EGP']);
    expect(store.getClaimGateTraces('chat-b').size).toBe(1);
    store.close();
  });

  it('upserts on the same inbound id and drops malformed rows on read', () => {
    const { store, path } = tempStore();
    store.saveClaimGateTrace({ chatId: 'chat-a', inboundMessageId: 'in1', trace: blockedTrace, createdAt: 1000 });
    store.saveClaimGateTrace({ chatId: 'chat-a', inboundMessageId: 'in1', trace: verifiedTrace, createdAt: 2000 });
    expect(store.getClaimGateTraces('chat-a').get('in1')?.unverified).toEqual([]);
    store.close();

    const db = new Database(path);
    db.run("INSERT INTO claim_gate_traces (inbound_message_id, chat_id, trace_json, created_at) VALUES ('bad', 'chat-a', '{\"claims\":42}', 3000)");
    db.close();
    const reopened = new SqliteStore({ dbPath: path });
    expect(reopened.getClaimGateTraces('chat-a').has('bad')).toBe(false);
    expect(reopened.getClaimGateTraces('chat-a').get('in1')).toEqual(verifiedTrace);
    reopened.close();
  });

  it('records the current schema version (15) for memory.core', () => {
    const { store, path } = tempStore();
    store.close();
    const db = new Database(path, { readonly: true });
    expect(readSchemaVersions(db)).toContainEqual({ store: 'memory.core', version: 15 });
    db.close();
  });

  it('pairs each trace with the reply its turn produced, never a neighbour', () => {
    const messages = [msg('in1', false), msg('out1', true, 'in1'), msg('in2', false), msg('out2', true), msg('in3', false), msg('out3', true)];
    const paired = attachClaimGateTraces(messages, new Map([['in1', verifiedTrace], ['in2', blockedTrace]]));
    expect(paired.find((m) => m.id === 'out1')?.claimGate).toEqual(verifiedTrace);
    // out2 names no inbound: order pairing gives it in2's trace, the turn that produced it.
    expect(paired.find((m) => m.id === 'out2')?.claimGate).toEqual(blockedTrace);
    // No trace for in3's turn: out3 stays bare instead of inheriting a neighbour's verdict.
    expect(paired.find((m) => m.id === 'out3')?.claimGate).toBeUndefined();
    expect(paired.find((m) => m.id === 'in1')?.claimGate).toBeUndefined();
  });

  it('a trace whose inbound is outside the loaded window pairs with nothing', () => {
    const messages = [msg('out9', true)];
    const paired = attachClaimGateTraces(messages, new Map([['in0', verifiedTrace]]));
    expect(paired[0]?.claimGate).toBeUndefined();
  });

  it('erases traces with the chat and on clear', () => {
    const { store } = tempStore();
    store.saveClaimGateTrace({ chatId: 'chat-a', inboundMessageId: 'in1', trace: verifiedTrace, createdAt: 1000 });
    store.saveClaimGateTrace({ chatId: 'chat-b', inboundMessageId: 'in9', trace: verifiedTrace, createdAt: 1000 });
    store.clearChatMessages('chat-a');
    expect(store.getClaimGateTraces('chat-a').size).toBe(0);
    expect(store.getClaimGateTraces('chat-b').size).toBe(1);
    store.deleteChat('chat-b');
    expect(store.getClaimGateTraces('chat-b').size).toBe(0);
    store.close();
  });

  it('summarizes verdicts, evidence kinds and bundle atomicity', () => {
    expect(summarizeClaimGate(verifiedTrace)).toEqual({
      verified: 2, blocked: 0, evidenceKinds: ['bundle', 'catalog'], bundleAtomic: true,
    });
    expect(summarizeClaimGate(blockedTrace)).toEqual({
      verified: 1, blocked: 1, evidenceKinds: ['brandbrain'], bundleAtomic: false,
    });
    // A legacy trace without records still summarizes from claims/unverified.
    expect(summarizeClaimGate({ claims: ['500 EGP'], unverified: ['500 EGP'], evidence: [] })).toEqual({
      verified: 0, blocked: 1, evidenceKinds: [], bundleAtomic: false,
    });
  });
});
