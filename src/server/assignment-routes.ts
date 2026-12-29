/**
 * #902: auto-assignment strategy settings, roster availability/opt-out,
 * blind FIFO pick-next queue, and atomic claim routes.
 *
 * Assignment routes notification ownership only; it creates no logins or
 * support-agent seats. The queue endpoint deliberately omits all contact
 * identifiers, names, phone numbers, and message text before claim.
 */
import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import {
  DEFAULT_ASSIGNMENT_STRATEGY,
  isCandidateAvailable,
  parseAssignmentStrategy,
  type RosterAssignmentCandidate,
} from '../domain/assignment-strategy';
import { isValidAssignee } from '../domain/conversation-lifecycle';
import { isRecord } from '../domain/sqlite-values';
import type { ApiDependencies } from './api';

const ASSIGNMENT_BODY_MAX_BYTES = 8_192;

async function readBoundedJson(
  c: Context,
): Promise<{ ok: true; body: unknown } | { ok: false; status: 400 | 413; error: string }> {
  let raw: string;
  try {
    raw = await readRequestBodyTextWithCap(c.req.raw, ASSIGNMENT_BODY_MAX_BYTES);
  } catch (err) {
    if (err instanceof MediaTooLargeError) {
      return { ok: false, status: 413, error: 'Request body too large' };
    }
    return { ok: false, status: 400, error: 'Invalid request body' };
  }
  try {
    return { ok: true, body: JSON.parse(raw) };
  } catch {
    return { ok: true, body: null };
  }
}

export type AssignmentRouteDeps = Pick<ApiDependencies, 'whatsappClient' | 'memoryStore' | 'sse' | 'ceoSettings'>;

interface RosterSnapshotEntry {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly workStartHour: number;
  readonly workEndHour: number;
  readonly active: boolean;
  readonly optedOut: boolean;
  readonly inWorkingHours: boolean;
  readonly available: boolean;
  readonly openAssignedCount: number;
  readonly lastAssignedAt: number | null;
}

function resolveTimeZone(deps: AssignmentRouteDeps): string | null {
  const zone = deps.ceoSettings?.getSettings().timeZone;
  return typeof zone === 'string' && zone.trim() ? zone.trim() : null;
}

function loadCandidates(deps: AssignmentRouteDeps): Array<RosterAssignmentCandidate & { name: string; role: string }> {
  const roster = deps.ceoSettings?.listRoster(false) ?? [];
  const states = deps.memoryStore.getAssignmentStore().getMemberStates();
  return roster.map((member) => ({
    id: member.id,
    name: member.name,
    role: member.role,
    workStartHour: member.workStartHour,
    workEndHour: member.workEndHour,
    active: member.active,
    optedOut: states.get(member.id)?.optedOut ?? false,
  }));
}

function buildMembersSnapshot(deps: AssignmentRouteDeps, nowMs: number, timeZone: string | null): RosterSnapshotEntry[] {
  const assignStore = deps.memoryStore.getAssignmentStore();
  const states = assignStore.getMemberStates();
  const openCounts = assignStore.getOpenAssignedCounts();
  return loadCandidates(deps).map((candidate) => {
    const available = isCandidateAvailable(candidate, nowMs, timeZone);
    const inWorkingHours = isCandidateAvailable({ ...candidate, active: true, optedOut: false }, nowMs, timeZone);
    return {
      id: candidate.id,
      name: candidate.name,
      role: candidate.role,
      workStartHour: candidate.workStartHour,
      workEndHour: candidate.workEndHour,
      active: candidate.active,
      optedOut: candidate.optedOut,
      inWorkingHours,
      available,
      openAssignedCount: openCounts.get(candidate.id) ?? 0,
      lastAssignedAt: states.get(candidate.id)?.lastAssignedAt ?? null,
    };
  });
}

export function registerAssignmentRoutes(app: Hono, deps: AssignmentRouteDeps): void {
  app.get('/api/assignment/settings', (c) => {
    const nowMs = Date.now();
    const timeZone = resolveTimeZone(deps);
    const strategy = deps.memoryStore.getAssignmentStore().getStrategy();
    return c.json({
      strategy,
      defaultStrategy: DEFAULT_ASSIGNMENT_STRATEGY,
      timeZone,
      members: buildMembersSnapshot(deps, nowMs, timeZone),
    });
  });

  app.put('/api/assignment/settings', async (c) => {
    const parsed = await readBoundedJson(c);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;
    const strategy = parseAssignmentStrategy(isRecord(body) ? body.strategy : undefined);
    if (!strategy) {
      return c.json({ error: 'strategy must be one of manual, round_robin, load_balanced, pick_next' }, 400);
    }
    const saved = deps.memoryStore.getAssignmentStore().setStrategy(strategy);
    deps.sse.broadcast('assignment_settings_updated', { strategy: saved });
    const nowMs = Date.now();
    const timeZone = resolveTimeZone(deps);
    return c.json({
      strategy: saved,
      defaultStrategy: DEFAULT_ASSIGNMENT_STRATEGY,
      timeZone,
      members: buildMembersSnapshot(deps, nowMs, timeZone),
    });
  });

  app.post('/api/assignment/roster/:memberId/opt-out', async (c) => {
    const memberId = c.req.param('memberId');
    if (!isValidAssignee(memberId)) {
      return c.json({ error: 'memberId must be owner or a roster member id' }, 400);
    }
    const parsed = await readBoundedJson(c);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;
    if (!isRecord(body) || typeof body.optedOut !== 'boolean') {
      return c.json({ error: 'optedOut boolean is required' }, 400);
    }
    const state = deps.memoryStore.getAssignmentStore().setMemberOptOut(memberId, body.optedOut);
    deps.sse.broadcast('assignment_settings_updated', { memberId, optedOut: state.optedOut });
    return c.json({ success: true, memberId: state.memberId, optedOut: state.optedOut, updatedAt: state.updatedAt });
  });

  // Blind FIFO queue: returns ONLY non-PII queue position/wait metadata before claim.
  app.get('/api/assignment/queue', (c) => {
    const limitParam = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(limitParam) ? limitParam : 50;
    const items = deps.memoryStore.getAssignmentStore().getBlindQueue(limit);
    return c.json({
      items,
      count: items.length,
      strategy: deps.memoryStore.getAssignmentStore().getStrategy(),
    });
  });

  app.post('/api/assignment/queue/claim', async (c) => {
    const parsed = await readBoundedJson(c);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;
    const assignee = isRecord(body) && typeof body.assignee === 'string' ? body.assignee : '';
    if (!isValidAssignee(assignee)) {
      return c.json({ error: 'assignee must be owner or a roster member id' }, 400);
    }
    const assignStore = deps.memoryStore.getAssignmentStore();
    const state = assignStore.getMemberStates().get(assignee);
    if (state?.optedOut) {
      return c.json({ error: 'member_opted_out', message: 'Opted-out members cannot claim queued conversations.' }, 409);
    }
    const rosterMember = deps.ceoSettings?.getRosterMemberById(assignee);
    if (rosterMember && !rosterMember.active) {
      return c.json({ error: 'member_inactive', message: 'Inactive roster members cannot claim queued conversations.' }, 409);
    }
    const result = assignStore.claimNextConversation(assignee);
    if (!result.ok) {
      if (result.reason === 'invalid_assignee') {
        return c.json({ error: 'assignee must be owner or a roster member id' }, 400);
      }
      return c.json({ claimed: false, reason: 'queue_empty' }, 200);
    }
    deps.sse.broadcast('chat_updated', { chatId: result.chat.id, assignee: result.assignee });
    return c.json({
      claimed: true,
      assignee: result.assignee,
      assignedAt: result.assignedAt,
      ticketId: result.ticketId,
      chat: result.chat,
    });
  });

  app.post('/api/chats/:chatId/auto-assign', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const result = deps.memoryStore.getAssignmentStore().autoAssignConversation(chatId, {
      candidates: loadCandidates(deps),
      timeZone: resolveTimeZone(deps),
    });
    if (!result.ok) {
      if (result.reason === 'not_found') return c.json({ error: 'Chat not found' }, 404);
      return c.json({ error: 'invalid_assignee' }, 400);
    }
    if (result.assigned) {
      deps.sse.broadcast('chat_updated', { chatId, assignee: result.assignee });
      return c.json({
        assigned: true,
        strategy: result.strategy,
        assignee: result.assignee,
        assignedAt: result.assignedAt,
        chat: result.chat,
      });
    }
    return c.json({ assigned: false, strategy: result.strategy, reason: result.reason });
  });
}
