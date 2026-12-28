import { chatSummary } from './response-contract-chat-shapes';
import type { ChatSummary } from './types';

export type AssignmentStrategy = 'manual' | 'round_robin' | 'load_balanced' | 'pick_next';

export interface AssignmentRosterMember {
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

export interface AssignmentSettingsSnapshot {
  readonly strategy: AssignmentStrategy;
  readonly defaultStrategy: AssignmentStrategy;
  readonly timeZone: string | null;
  readonly members: AssignmentRosterMember[];
}

export interface BlindQueueTicket {
  readonly ticketId: string;
  readonly position: number;
  readonly status: 'open' | 'pending';
  readonly waitingSince: number;
  readonly waitingMs: number;
  readonly isGroup: boolean;
}

export interface ClaimNextOutcome {
  readonly claimed: boolean;
  readonly assignee?: string;
  readonly ticketId?: string;
  readonly chatId?: string;
  readonly chat?: ChatSummary;
  readonly reason?: string;
}

const STRATEGIES: readonly AssignmentStrategy[] = ['manual', 'round_robin', 'load_balanced', 'pick_next'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStrategy(value: unknown): AssignmentStrategy {
  return STRATEGIES.find((item) => item === value) ?? 'manual';
}

function parseMember(value: unknown): AssignmentRosterMember | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return undefined;
  return {
    id: value.id,
    name: value.name,
    role: typeof value.role === 'string' ? value.role : 'team',
    workStartHour: typeof value.workStartHour === 'number' ? value.workStartHour : 9,
    workEndHour: typeof value.workEndHour === 'number' ? value.workEndHour : 21,
    active: value.active !== false,
    optedOut: value.optedOut === true,
    inWorkingHours: value.inWorkingHours === true,
    available: value.available === true,
    openAssignedCount: typeof value.openAssignedCount === 'number' ? value.openAssignedCount : 0,
    lastAssignedAt: typeof value.lastAssignedAt === 'number' ? value.lastAssignedAt : null,
  };
}

function parseSettings(value: unknown): AssignmentSettingsSnapshot {
  if (!isRecord(value)) throw new Error('Invalid assignment settings response');
  const membersRaw = Array.isArray(value.members) ? value.members : [];
  const members: AssignmentRosterMember[] = [];
  for (const item of membersRaw) {
    const parsed = parseMember(item);
    if (parsed) members.push(parsed);
  }
  return {
    strategy: parseStrategy(value.strategy),
    defaultStrategy: parseStrategy(value.defaultStrategy),
    timeZone: typeof value.timeZone === 'string' ? value.timeZone : null,
    members,
  };
}

function parseTicket(value: unknown): BlindQueueTicket | undefined {
  if (!isRecord(value) || typeof value.ticketId !== 'string') return undefined;
  return {
    ticketId: value.ticketId,
    position: typeof value.position === 'number' ? value.position : 0,
    status: value.status === 'pending' ? 'pending' : 'open',
    waitingSince: typeof value.waitingSince === 'number' ? value.waitingSince : 0,
    waitingMs: typeof value.waitingMs === 'number' ? value.waitingMs : 0,
    isGroup: value.isGroup === true,
  };
}

export const assignmentApi = {
  async getSettings(): Promise<AssignmentSettingsSnapshot> {
    const res = await fetch('/api/assignment/settings');
    if (!res.ok) throw new Error('Failed to load assignment settings');
    return parseSettings(await res.json());
  },

  async setStrategy(strategy: AssignmentStrategy): Promise<AssignmentSettingsSnapshot> {
    const res = await fetch('/api/assignment/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ strategy }),
    });
    if (!res.ok) throw new Error('Failed to update assignment strategy');
    return parseSettings(await res.json());
  },

  async setOptOut(memberId: string, optedOut: boolean): Promise<void> {
    const res = await fetch(`/api/assignment/roster/${encodeURIComponent(memberId)}/opt-out`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ optedOut }),
    });
    if (!res.ok) throw new Error('Failed to update member availability');
  },

  async getQueue(): Promise<BlindQueueTicket[]> {
    const res = await fetch('/api/assignment/queue');
    if (!res.ok) throw new Error('Failed to load queue');
    const body: unknown = await res.json();
    if (!isRecord(body) || !Array.isArray(body.items)) return [];
    const items: BlindQueueTicket[] = [];
    for (const raw of body.items) {
      const parsed = parseTicket(raw);
      if (parsed) items.push(parsed);
    }
    return items;
  },

  async claimNext(assignee: string): Promise<ClaimNextOutcome> {
    const res = await fetch('/api/assignment/queue/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignee }),
    });
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = isRecord(body) && typeof body.message === 'string' ? body.message : 'Failed to claim next conversation';
      throw new Error(msg);
    }
    if (!isRecord(body)) return { claimed: false };
    const rawChat = body.chat;
    const chat = chatSummary(rawChat) ? rawChat : undefined;
    const chatId = chat?.id ?? (isRecord(rawChat) && typeof rawChat.id === 'string' ? rawChat.id : undefined);
    return {
      claimed: body.claimed === true,
      assignee: typeof body.assignee === 'string' ? body.assignee : undefined,
      ticketId: typeof body.ticketId === 'string' ? body.ticketId : undefined,
      chatId,
      chat,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    };
  },
};
