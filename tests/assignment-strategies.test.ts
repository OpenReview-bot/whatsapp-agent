import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { AssignmentStore } from '../src/domain/assignment-store';
import {
  DEFAULT_ASSIGNMENT_STRATEGY,
  filterAvailableCandidates,
  pickLoadBalancedCandidate,
  pickRoundRobinCandidate,
  type RosterAssignmentCandidate,
} from '../src/domain/assignment-strategy';
import { isValidAssignee } from '../src/domain/conversation-lifecycle';
import { SqliteStore } from '../src/domain/db';
import { MemoryStore } from '../src/domain/memory-store';
import { CeoExecutiveSettingsStore } from '../src/agent/team-coordinator/executive/ceo-settings';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const MEMBER_A = '11111111-1111-4111-8111-111111111111';
const MEMBER_B = '22222222-2222-4222-8222-222222222222';
const MEMBER_C = '33333333-3333-4333-8333-333333333333';
const ROSTER_PHONE_MEMBER = 'member_201001234567';

const CHAT_1 = '201000000001@s.whatsapp.net';
const CHAT_2 = '201000000002@s.whatsapp.net';
const CHAT_3 = '201000000003@s.whatsapp.net';
const CHAT_4 = '201000000004@s.whatsapp.net';

const tempDirs: string[] = [];
const memoryStores: MemoryStore[] = [];
const execStores: CeoExecutiveSettingsStore[] = [];

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wa-assign-902-'));
  tempDirs.push(dir);
  return dir;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json();
  if (!isRecord(body)) throw new Error('Expected JSON object');
  return body;
}

function readRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error('Expected JSON array');
  return value.map((item) => {
    if (!isRecord(item)) throw new Error('Expected JSON object item');
    return item;
  });
}

function makeCandidate(overrides: Partial<RosterAssignmentCandidate> & { id: string }): RosterAssignmentCandidate {
  return {
    workStartHour: 9,
    workEndHour: 17,
    active: true,
    optedOut: false,
    ...overrides,
  };
}

function createTestApi(options?: { withRoster?: boolean }) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  memoryStores.push(memoryStore);
  const ceoSettings = options?.withRoster ? new CeoExecutiveSettingsStore(join(freshDir(), 'ceo.sqlite')) : undefined;
  if (ceoSettings) execStores.push(ceoSettings);
  const whatsappClient = new WhatsAppSocketClient();
  const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
  const sse = new SSEBroadcaster();
  const events: Array<{ event: string; data: unknown }> = [];
  const origBroadcast = sse.broadcast.bind(sse);
  sse.broadcast = (event, data) => {
    events.push({ event, data });
    origBroadcast(event, data);
  };
  const app = createApiServer({ memoryStore, whatsappClient, moderatorAgent, sse, ceoSettings });
  return { app, memoryStore, ceoSettings, events };
}

afterEach(() => {
  for (const store of memoryStores.splice(0)) store.close();
  for (const store of execStores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('assignment strategy selection & availability (#902)', () => {
  it('defaults to manual strategy', () => {
    expect(DEFAULT_ASSIGNMENT_STRATEGY).toBe('manual');
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      expect(store.getAssignmentStore().getStrategy()).toBe('manual');
    } finally {
      store.closeForTesting();
    }
  });

  it('accepts owner, UUIDs, and team_roster member_<digits> ids as assignees', () => {
    expect(isValidAssignee('owner')).toBe(true);
    expect(isValidAssignee(MEMBER_A)).toBe(true);
    expect(isValidAssignee(ROSTER_PHONE_MEMBER)).toBe(true);
    expect(isValidAssignee('member_12')).toBe(false);
    expect(isValidAssignee('not a member!')).toBe(false);
    expect(isValidAssignee('random person')).toBe(false);
  });

  it('filters availability by active flag, opt-out, and working hours in the configured time zone', () => {
    const candidates = [
      makeCandidate({ id: MEMBER_A, workStartHour: 9, workEndHour: 17, active: true, optedOut: false }),
      makeCandidate({ id: MEMBER_B, workStartHour: 9, workEndHour: 17, active: false, optedOut: false }),
      makeCandidate({ id: MEMBER_C, workStartHour: 9, workEndHour: 17, active: true, optedOut: true }),
      makeCandidate({ id: '44444444-4444-4444-8444-444444444444', workStartHour: 22, workEndHour: 6, active: true, optedOut: false }),
      makeCandidate({ id: '55555555-5555-4555-8555-555555555555', workStartHour: 9, workEndHour: 9, active: true, optedOut: false }),
    ];

    // 2026-07-01T10:00:00Z -> 10:00 in UTC (inside 9-17 and all-day 9-9; outside overnight 22-6)
    const utcMorning = Date.parse('2026-07-01T10:00:00Z');
    expect(filterAvailableCandidates(candidates, utcMorning, 'UTC').map((c) => c.id)).toEqual([
      MEMBER_A,
      '55555555-5555-4555-8555-555555555555',
    ]);

    // 2026-07-01T23:00:00Z -> 23:00 in UTC (inside overnight 22-6 and all-day 9-9; outside 9-17)
    const utcNight = Date.parse('2026-07-01T23:00:00Z');
    expect(filterAvailableCandidates(candidates, utcNight, 'UTC').map((c) => c.id)).toEqual([
      '44444444-4444-4444-8444-444444444444',
      '55555555-5555-4555-8555-555555555555',
    ]);

    // 2026-07-01T12:00:00Z is 08:00 EDT in America/New_York (before 9:00 start)
    const nyBeforeStart = Date.parse('2026-07-01T12:00:00Z');
    expect(filterAvailableCandidates(candidates, nyBeforeStart, 'America/New_York').map((c) => c.id)).toEqual([
      '55555555-5555-4555-8555-555555555555',
    ]);

    // 2026-07-01T13:00:00Z is 09:00 EDT in America/New_York (at 9:00 start)
    const nyAtStart = Date.parse('2026-07-01T13:00:00Z');
    expect(filterAvailableCandidates(candidates, nyAtStart, 'America/New_York').map((c) => c.id)).toEqual([
      MEMBER_A,
      '55555555-5555-4555-8555-555555555555',
    ]);
  });

  it('round-robin selects oldest last-assigned (never assigned first, tie-break by id)', () => {
    const candidates = [
      makeCandidate({ id: MEMBER_C }),
      makeCandidate({ id: MEMBER_A }),
      makeCandidate({ id: MEMBER_B }),
    ];
    const lastAssigned = new Map<string, number | null>([
      [MEMBER_A, 2000],
      [MEMBER_B, 1000],
      [MEMBER_C, null],
    ]);
    expect(pickRoundRobinCandidate(candidates, lastAssigned)?.id).toBe(MEMBER_C);

    lastAssigned.set(MEMBER_C, 3000);
    expect(pickRoundRobinCandidate(candidates, lastAssigned)?.id).toBe(MEMBER_B);

    // Equal timestamps tie-break deterministically by id ascending.
    lastAssigned.set(MEMBER_A, 5000);
    lastAssigned.set(MEMBER_B, 5000);
    lastAssigned.set(MEMBER_C, 5000);
    expect(pickRoundRobinCandidate(candidates, lastAssigned)?.id).toBe(MEMBER_A);
  });

  it('load-balanced selects fewest open assigned conversations, breaking ties by oldest last-assigned then id', () => {
    const candidates = [
      makeCandidate({ id: MEMBER_A }),
      makeCandidate({ id: MEMBER_B }),
      makeCandidate({ id: MEMBER_C }),
    ];
    const openCounts = new Map<string, number>([
      [MEMBER_A, 3],
      [MEMBER_B, 1],
      [MEMBER_C, 1],
    ]);
    const lastAssigned = new Map<string, number | null>([
      [MEMBER_A, 500],
      [MEMBER_B, 2000],
      [MEMBER_C, 1000],
    ]);
    expect(pickLoadBalancedCandidate(candidates, openCounts, lastAssigned)?.id).toBe(MEMBER_C);
  });
});

describe('AssignmentStore persistence, strategies & atomicity (#902)', () => {
  it('manual strategy leaves conversations unassigned with no mutation', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.saveChat({ id: CHAT_1, name: 'Alice', unreadCount: 1, isGroup: false, agentMode: 'human' });
      const res = store.getAssignmentStore().autoAssignConversation(CHAT_1, {
        candidates: [makeCandidate({ id: MEMBER_A })],
        nowMs: Date.parse('2026-07-01T10:00:00Z'),
        timeZone: 'UTC',
      });
      expect(res).toMatchObject({ ok: true, assigned: false, reason: 'manual_strategy', strategy: 'manual' });
      expect(store.getChat(CHAT_1)?.assignee).toBeUndefined();
      expect(store.listLifecycleEvents(CHAT_1)).toHaveLength(0);
    } finally {
      store.closeForTesting();
    }
  });

  it('round_robin rotates deterministically across available members and skips unavailable ones', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const assign = store.getAssignmentStore();
      assign.setStrategy('round_robin');
      assign.setMemberOptOut(MEMBER_B, true);
      const candidates = [
        makeCandidate({ id: MEMBER_A, workStartHour: 9, workEndHour: 17 }),
        makeCandidate({ id: MEMBER_B, workStartHour: 9, workEndHour: 17 }),
        makeCandidate({ id: MEMBER_C, workStartHour: 9, workEndHour: 17 }),
      ];
      for (const id of [CHAT_1, CHAT_2, CHAT_3]) {
        store.saveChat({ id, name: id, unreadCount: 1, isGroup: false, agentMode: 'human' });
      }
      const base = Date.parse('2026-07-01T10:00:00Z');
      const r1 = assign.autoAssignConversation(CHAT_1, { candidates, nowMs: base, timeZone: 'UTC' });
      const r2 = assign.autoAssignConversation(CHAT_2, { candidates, nowMs: base + 1000, timeZone: 'UTC' });
      const r3 = assign.autoAssignConversation(CHAT_3, { candidates, nowMs: base + 2000, timeZone: 'UTC' });

      expect(r1).toMatchObject({ ok: true, assigned: true, assignee: MEMBER_A, strategy: 'round_robin' });
      expect(r2).toMatchObject({ ok: true, assigned: true, assignee: MEMBER_C, strategy: 'round_robin' });
      expect(r3).toMatchObject({ ok: true, assigned: true, assignee: MEMBER_A, strategy: 'round_robin' });

      // Outside working hours -> unassigned, no mutation.
      store.saveChat({ id: CHAT_4, name: 'Night', unreadCount: 1, isGroup: false, agentMode: 'human' });
      const night = assign.autoAssignConversation(CHAT_4, {
        candidates,
        nowMs: Date.parse('2026-07-01T22:00:00Z'),
        timeZone: 'UTC',
      });
      expect(night).toMatchObject({ ok: true, assigned: false, reason: 'no_available_member', strategy: 'round_robin' });
      expect(store.getChat(CHAT_4)?.assignee).toBeUndefined();
    } finally {
      store.closeForTesting();
    }
  });

  it('load_balanced counts only open/pending conversations and ignores resolved ones', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const assign = store.getAssignmentStore();
      assign.setStrategy('load_balanced');
      const candidates = [makeCandidate({ id: MEMBER_A }), makeCandidate({ id: MEMBER_B })];

      store.saveChat({ id: CHAT_1, name: 'C1', unreadCount: 0, isGroup: false, agentMode: 'human' });
      store.saveChat({ id: CHAT_2, name: 'C2', unreadCount: 0, isGroup: false, agentMode: 'human' });
      store.saveChat({ id: CHAT_3, name: 'C3', unreadCount: 0, isGroup: false, agentMode: 'human' });

      store.assignConversation(CHAT_1, MEMBER_A, 'owner', 1000);
      store.assignConversation(CHAT_2, MEMBER_B, 'owner', 2000);
      // Resolving CHAT_1 drops MEMBER_A's open load to 0.
      store.setConversationStatus(CHAT_1, 'resolved', 'owner', 2500);

      const res = assign.autoAssignConversation(CHAT_3, {
        candidates,
        nowMs: Date.parse('2026-07-01T10:00:00Z'),
        timeZone: 'UTC',
      });
      expect(res).toMatchObject({ ok: true, assigned: true, assignee: MEMBER_A, strategy: 'load_balanced' });
    } finally {
      store.closeForTesting();
    }
  });

  it('pick_next queues FIFO with zero contact details exposed before claim', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const assign = store.getAssignmentStore();
      assign.setStrategy('pick_next');
      store.saveChat({
        id: CHAT_2,
        name: 'Secret Customer Two',
        phoneNumber: '+201000000002',
        lastMessage: 'Private order details',
        lastTimestamp: 2000,
        unreadCount: 1,
        isGroup: false,
        agentMode: 'human',
      });
      store.saveChat({
        id: CHAT_1,
        name: 'Secret Customer One',
        phoneNumber: '+201000000001',
        lastMessage: 'Confidential complaint',
        lastTimestamp: 1000,
        unreadCount: 1,
        isGroup: false,
        agentMode: 'human',
      });

      const auto = assign.autoAssignConversation(CHAT_1, { candidates: [makeCandidate({ id: MEMBER_A })], nowMs: 3000, timeZone: 'UTC' });
      expect(auto).toMatchObject({ ok: true, assigned: false, reason: 'queued_for_pick_next', strategy: 'pick_next' });

      const queue = assign.getBlindQueue(10, 5000);
      expect(queue).toHaveLength(2);
      const serialized = JSON.stringify(queue);
      expect(serialized).not.toContain(CHAT_1);
      expect(serialized).not.toContain(CHAT_2);
      expect(serialized).not.toContain('Secret Customer');
      expect(serialized).not.toContain('201000000001');
      expect(serialized).not.toContain('Confidential complaint');
      expect(serialized).not.toContain('Private order details');
      expect(queue[0]?.position).toBe(1);
      expect(queue[0]?.waitingSince).toBe(1000);
      expect(queue[0]?.waitingMs).toBe(4000);

      const claimed = assign.claimNextConversation(MEMBER_A, 5000);
      expect(claimed.ok).toBe(true);
      if (claimed.ok) {
        expect(claimed.chat.id).toBe(CHAT_1);
        expect(claimed.assignee).toBe(MEMBER_A);
      }
      expect(assign.getBlindQueue(10, 5000)).toHaveLength(1);
    } finally {
      store.closeForTesting();
    }
  });

  it('atomic pick-next claim yields exactly one winner under concurrent connections (regression #869)', async () => {
    const dbPath = join(freshDir(), 'race.sqlite');
    const mainStore = new SqliteStore({ dbPath });
    try {
      mainStore.saveChat({
        id: CHAT_1,
        name: 'Race Target',
        lastTimestamp: 1000,
        unreadCount: 1,
        isGroup: false,
        agentMode: 'human',
      });
      mainStore.getAssignmentStore().setStrategy('pick_next');
      // Seed one blind ticket ahead of the race.
      expect(mainStore.getAssignmentStore().getBlindQueue(10, 2000)).toHaveLength(1);

      const contenders = [MEMBER_A, MEMBER_B, MEMBER_C, 'owner', ROSTER_PHONE_MEMBER, '44444444-4444-4444-8444-444444444444'];
      const dbs = contenders.map(() => {
        const db = new Database(dbPath);
        db.run('PRAGMA busy_timeout = 5000;');
        return db;
      });
      try {
        const results = await Promise.all(dbs.map((db, idx) => new Promise((resolve) => {
          const store = new AssignmentStore(db, mainStore.getCrmStore(), (id) => {
            const row = db.query<{
              id: string; name: string; unread_count: number; is_group: number; agent_mode: string;
              conversation_status: string; assignee: string | null; lifecycle_version: number;
            }, [string]>('SELECT id, name, unread_count, is_group, agent_mode, conversation_status, assignee, lifecycle_version FROM chats WHERE id = ?;').get(id);
            if (!row) return undefined;
            const agentMode = row.agent_mode === 'autopilot' || row.agent_mode === 'copilot' ? row.agent_mode : 'human';
            const conversationStatus = row.conversation_status === 'pending' || row.conversation_status === 'resolved'
              ? row.conversation_status
              : 'open';
            return {
              id: row.id,
              name: row.name,
              unreadCount: row.unread_count,
              isGroup: row.is_group === 1,
              agentMode,
              conversationStatus,
              assignee: row.assignee ?? undefined,
              lifecycleVersion: row.lifecycle_version,
            };
          });
          setTimeout(() => {
            resolve(store.claimNextConversation(contenders[idx] ?? MEMBER_A, 3000 + idx));
          }, 0);
        })));
        const winners = results.filter((r): r is { ok: true; assignee: string } => isRecord(r) && r.ok === true);
        const losers = results.filter((r): r is { ok: false; reason: string } => isRecord(r) && r.ok === false);
        expect(winners).toHaveLength(1);
        const winner = winners[0];
        expect(winner).toBeDefined();
        expect(losers).toHaveLength(contenders.length - 1);
        for (const loser of losers) expect(loser.reason).toBe('queue_empty');
        if (winner) expect(mainStore.getChat(CHAT_1)?.assignee).toBe(winner.assignee);
        expect(mainStore.listLifecycleEvents(CHAT_1).filter((e) => e.kind === 'assigned')).toHaveLength(1);
      } finally {
        for (const db of dbs) db.close();
      }
    } finally {
      mainStore.closeForTesting();
    }
  });
});

describe('assignment REST API (#902)', () => {
  it('exposes strategy settings, opt-out toggle, blind queue without PII, and claim/rollback endpoints', async () => {
    const { app, memoryStore, ceoSettings, events } = createTestApi({ withRoster: true });
    ceoSettings?.updateSettings({ timeZone: 'UTC' });
    ceoSettings?.upsertRosterMember({
      id: MEMBER_A,
      name: 'Nadia',
      role: 'support',
      phone: '+201001111111',
      workStartHour: 0,
      workEndHour: 0,
      active: true,
    });
    ceoSettings?.upsertRosterMember({
      id: MEMBER_B,
      name: 'Omar',
      role: 'support',
      phone: '+201002222222',
      workStartHour: 0,
      workEndHour: 0,
      active: true,
    });

    const initial = await readJson(await app.request('/api/assignment/settings'));
    expect(initial.strategy).toBe('manual');
    expect(initial.defaultStrategy).toBe('manual');
    expect(readRecords(initial.members)).toHaveLength(2);

    const invalid = await app.request('/api/assignment/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ strategy: 'skills_based' }),
    });
    expect(invalid.status).toBe(400);

    const setPickNext = await app.request('/api/assignment/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ strategy: 'pick_next' }),
    });
    expect(setPickNext.status).toBe(200);
    expect((await readJson(setPickNext)).strategy).toBe('pick_next');

    const optOut = await app.request(`/api/assignment/roster/${encodeURIComponent(MEMBER_B)}/opt-out`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ optedOut: true }),
    });
    expect(optOut.status).toBe(200);

    memoryStore.saveChat({
      id: CHAT_1,
      name: 'Hidden Buyer',
      phoneNumber: '+201000000001',
      lastMessage: 'Need pricing ASAP',
      lastTimestamp: 1000,
      unreadCount: 2,
      isGroup: false,
      agentMode: 'human',
    });

    const queueRes = await app.request('/api/assignment/queue');
    expect(queueRes.status).toBe(200);
    const queueBody = await queueRes.text();
    expect(queueBody).not.toContain('Hidden Buyer');
    expect(queueBody).not.toContain('201000000001');
    expect(queueBody).not.toContain('Need pricing ASAP');

    const optedOutClaim = await app.request('/api/assignment/queue/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignee: MEMBER_B }),
    });
    expect(optedOutClaim.status).toBe(409);

    const claimRes = await app.request('/api/assignment/queue/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignee: MEMBER_A }),
    });
    expect(claimRes.status).toBe(200);
    const claimed = await readJson(claimRes);
    expect(claimed.claimed).toBe(true);
    expect(claimed.assignee).toBe(MEMBER_A);
    expect(isRecord(claimed.chat) && claimed.chat.id).toBe(CHAT_1);
    expect(events.some((e) => e.event === 'chat_updated')).toBe(true);

    // Switch to round_robin and auto-assign CHAT_2.
    await app.request('/api/assignment/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ strategy: 'round_robin' }),
    });
    memoryStore.saveChat({
      id: CHAT_2,
      name: 'Auto Chat',
      unreadCount: 1,
      isGroup: false,
      agentMode: 'human',
    });
    const autoRes = await app.request(`/api/chats/${encodeURIComponent(CHAT_2)}/auto-assign`, { method: 'POST' });
    expect(autoRes.status).toBe(200);
    expect((await readJson(autoRes)).assignee).toBe(MEMBER_A);

    // Rollback to manual.
    const rollback = await app.request('/api/assignment/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ strategy: 'manual' }),
    });
    expect(rollback.status).toBe(200);
    expect((await readJson(rollback)).strategy).toBe('manual');
  });

  it('removes ticket rows on deleteChat and clearAllChats so recreated chats get fresh tickets', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    memoryStores.push(memory);
    const store = memory.getAssignmentStore();
    memory.saveChat({ id: CHAT_1, name: 'Temp 1', unreadCount: 1, isGroup: false, agentMode: 'human', lastTimestamp: 1000 });
    const firstTicket = store.getBlindQueue(10, 2000)[0]?.ticketId;
    expect(firstTicket).toBeDefined();

    memory.deleteChat(CHAT_1);
    memory.saveChat({ id: CHAT_1, name: 'Temp 1 recreated', unreadCount: 1, isGroup: false, agentMode: 'human', lastTimestamp: 3000 });
    const secondTicket = store.getBlindQueue(10, 4000)[0]?.ticketId;
    expect(secondTicket).toBeDefined();
    expect(secondTicket).not.toBe(firstTicket);

    memory.clearAllChats();
    memory.saveChat({ id: CHAT_1, name: 'Temp 1 after clear', unreadCount: 1, isGroup: false, agentMode: 'human', lastTimestamp: 5000 });
    const thirdTicket = store.getBlindQueue(10, 6000)[0]?.ticketId;
    expect(thirdTicket).toBeDefined();
    expect(thirdTicket).not.toBe(secondTicket);
  });

  it('preserves FIFO queue order when saveChat updates lastTimestamp on a chat without firstInboundAt', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    memoryStores.push(memory);
    const store = memory.getAssignmentStore();
    memory.saveChat({ id: CHAT_1, name: 'A', unreadCount: 1, isGroup: false, agentMode: 'human', lastTimestamp: 1000 });
    memory.saveChat({ id: CHAT_2, name: 'B', unreadCount: 1, isGroup: false, agentMode: 'human', lastTimestamp: 2000 });

    const before = store.getBlindQueue(10, 2500);
    expect(before.length).toBe(2);
    const ticketA = before[0]?.ticketId;
    if (!ticketA) throw new Error('Expected ticketA');
    expect(before[0]?.waitingSince).toBe(1000);

    // Mutate only A's lastTimestamp to be newer than B.
    memory.saveChat({ id: CHAT_1, name: 'A', unreadCount: 2, isGroup: false, agentMode: 'human', lastTimestamp: 9000 });
    const after = store.getBlindQueue(10, 9500);
    expect(after[0]?.ticketId).toBe(ticketA);
    expect(after[0]?.waitingSince).toBe(1000);

    const claimed = store.claimNextConversation(MEMBER_A, 9600);
    expect(claimed.ok && claimed.chat.id).toBe(CHAT_1);
  });

  it('advances round-robin rotation deterministically across equal timestamps', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    memoryStores.push(memory);
    const store = memory.getAssignmentStore();
    store.setStrategy('round_robin');
    const candidates = [
      makeCandidate({ id: MEMBER_A, workStartHour: 0, workEndHour: 24 }),
      makeCandidate({ id: MEMBER_B, workStartHour: 0, workEndHour: 24 }),
    ];
    const sameNow = 1_700_000_000_000;
    const assigned: string[] = [];
    for (const chatId of [CHAT_1, CHAT_2, CHAT_3, CHAT_4]) {
      memory.saveChat({ id: chatId, name: chatId, unreadCount: 1, isGroup: false, agentMode: 'human' });
      const res = store.autoAssignConversation(chatId, { candidates, nowMs: sameNow, timeZone: 'UTC' });
      expect(res.ok && res.assigned).toBe(true);
      if (res.ok && res.assigned) assigned.push(res.assignee);
    }
    expect(assigned).toEqual([MEMBER_A, MEMBER_B, MEMBER_A, MEMBER_B]);
  });

  it('returns 413 on oversized assignment request bodies before JSON parsing (FL-072)', async () => {
    const { app } = createTestApi({ withRoster: true });
    const huge = JSON.stringify({ strategy: 'manual', pad: 'x'.repeat(20_000) });

    const s = await app.request('/api/assignment/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: huge,
    });
    expect(s.status).toBe(413);

    const o = await app.request(`/api/assignment/roster/${MEMBER_A}/opt-out`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: huge,
    });
    expect(o.status).toBe(413);

    const c = await app.request('/api/assignment/queue/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: huge,
    });
    expect(c.status).toBe(413);
  });
});
