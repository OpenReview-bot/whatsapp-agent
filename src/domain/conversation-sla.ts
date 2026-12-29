/**
 * #899: pure SLA escalation ladder rules for held and handed-off conversations.
 *
 * Computes timezone-aware deadlines (reusing zoned-time), tracks pickup, first
 * response, resolution, escalation, and expiry rungs, and enforces dedup keys,
 * escalation caps, and default-off auto-resume behind a flag and kill switch.
 * The ladder never produces customer-facing message content.
 */
import { isRecord } from './sqlite-values';
import type { AgentMode, ConversationStatus } from './types';
import { isInsideWorkingHours, isValidTimeZone, zonedSlot } from './zoned-time';

export const SLA_STAGES = [
  'ok',
  'pickup_breached',
  'first_response_breached',
  'resolution_breached',
  'escalated',
  'expired',
] as const;
export type SlaStage = (typeof SLA_STAGES)[number];

export const SLA_RUNGS = [
  'pickup',
  'first_response',
  'resolution',
  'escalation',
  'expiry',
] as const;
export type SlaRung = (typeof SLA_RUNGS)[number];

export const SLA_SOURCE_REASONS = ['pending', 'human_mode', 'held_draft', 'assigned'] as const;
export type SlaSourceReason = (typeof SLA_SOURCE_REASONS)[number];

export const SLA_AUTO_RESUME_FLAG = 'SLA_AUTO_RESUME_ENABLED';
export const SLA_AUTO_RESUME_KILL_SWITCH_FLAG = 'SLA_AUTO_RESUME_KILL_SWITCH';

const MAX_TARGET_MINUTES = 90 * 24 * 60;
const MAX_ESCALATIONS_CAP = 10;
const MAX_NOTIFICATIONS_CAP = 20;
const MAX_WORKING_DAY_SCAN_MINUTES = 365 * 24 * 60;
const WORKING_STEP_MINUTES = 5;

export interface SlaWorkingHours {
  startHour: number;
  endHour: number;
}

export interface ConversationSlaSettings {
  enabled: boolean;
  pickupTargetMinutes: number;
  firstResponseTargetMinutes: number;
  resolutionTargetMinutes: number;
  escalationTargetMinutes: number;
  escalationStepMinutes: number;
  expiryTargetMinutes: number;
  maxEscalations: number;
  maxNotificationsPerCycle: number;
  timeZone: string | null;
  workingHours: SlaWorkingHours | null;
  autoResumeAutopilot: boolean;
  autoResumeKillSwitch: boolean;
  updatedAt: number;
}

export const DEFAULT_SLA_SETTINGS: ConversationSlaSettings = {
  enabled: false,
  pickupTargetMinutes: 15,
  firstResponseTargetMinutes: 30,
  resolutionTargetMinutes: 240,
  escalationTargetMinutes: 60,
  escalationStepMinutes: 60,
  expiryTargetMinutes: 1440,
  maxEscalations: 3,
  maxNotificationsPerCycle: 5,
  timeZone: null,
  workingHours: null,
  autoResumeAutopilot: false,
  autoResumeKillSwitch: false,
  updatedAt: 0,
};

export interface ConversationSlaState {
  chatId: string;
  cycleId: string;
  sourceReason: SlaSourceReason;
  startedAt: number;
  anchorMessageAt?: number;
  anchorMessageId?: string;
  lastHumanReplyAt?: number;
  pickupDueAt?: number;
  firstResponseDueAt?: number;
  resolutionDueAt?: number;
  escalationDueAt?: number;
  expiryDueAt?: number;
  pickedUpAt?: number;
  firstRespondedAt?: number;
  resolvedAt?: number;
  stage: SlaStage;
  breaches: SlaRung[];
  escalationCount: number;
  lastEscalatedAt?: number;
  lastNotifiedAt?: number;
  autoResumedAt?: number;
  updatedAt: number;
}

export interface ChatSlaSummary {
  stage: SlaStage;
  breaches: SlaRung[];
  escalationCount: number;
  sourceReason: SlaSourceReason;
  nextDeadlineAt?: number;
  pickupDueAt?: number;
  firstResponseDueAt?: number;
  resolutionDueAt?: number;
  escalationDueAt?: number;
  expiryDueAt?: number;
  autoResumedAt?: number;
  resolvedAt?: number;
}

export interface SlaNotificationIntent {
  dedupKey: string;
  rung: SlaRung | 'auto_resume';
  stage: SlaStage;
  escalationCount: number;
  dueAt?: number;
}

export interface SlaEvaluationInput {
  chatId: string;
  conversationStatus: ConversationStatus;
  agentMode: AgentMode;
  assignee?: string;
  hasPendingHeldDraft: boolean;
  lastCustomerMessageAt?: number;
  lastCustomerMessageId?: string;
  lastHumanReplyAt?: number;
  existing?: ConversationSlaState;
  settings: ConversationSlaSettings;
  notificationsSentInCycle: number;
  nowMs: number;
  autoResumeFlagEnabled: boolean;
  autoResumeKillSwitchActive: boolean;
}

export interface SlaEvaluationOutcome {
  state?: ConversationSlaState;
  notifications: SlaNotificationIntent[];
  shouldAutoResume: boolean;
  closed: boolean;
}

export function isSlaStage(value: unknown): value is SlaStage {
  return typeof value === 'string' && SLA_STAGES.some((stage) => stage === value);
}

export function isSlaRung(value: unknown): value is SlaRung {
  return typeof value === 'string' && SLA_RUNGS.some((rung) => rung === value);
}

export function isSlaSourceReason(value: unknown): value is SlaSourceReason {
  return typeof value === 'string' && SLA_SOURCE_REASONS.some((reason) => reason === value);
}

export function parseSlaBreaches(value: unknown): SlaRung[] {
  if (!Array.isArray(value)) return [];
  const out: SlaRung[] = [];
  for (const entry of value) {
    if (isSlaRung(entry) && !out.includes(entry)) out.push(entry);
  }
  return out;
}

const isBoundedInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

export function validateSlaSettingsPatch(
  raw: unknown,
): { ok: true; patch: Partial<ConversationSlaSettings> } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: 'Settings body must be an object' };
  const patch: Partial<ConversationSlaSettings> = {};
  const targetKeys = [
    'pickupTargetMinutes',
    'firstResponseTargetMinutes',
    'resolutionTargetMinutes',
    'escalationTargetMinutes',
    'escalationStepMinutes',
    'expiryTargetMinutes',
  ] as const;
  for (const key of targetKeys) {
    if (!(key in raw)) continue;
    if (!isBoundedInt(raw[key], 0, MAX_TARGET_MINUTES)) {
      return { ok: false, error: `${key} must be an integer between 0 and ${MAX_TARGET_MINUTES}` };
    }
    patch[key] = raw[key];
  }
  if ('enabled' in raw) {
    if (typeof raw.enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' };
    patch.enabled = raw.enabled;
  }
  if ('autoResumeAutopilot' in raw) {
    if (typeof raw.autoResumeAutopilot !== 'boolean') return { ok: false, error: 'autoResumeAutopilot must be a boolean' };
    patch.autoResumeAutopilot = raw.autoResumeAutopilot;
  }
  if ('autoResumeKillSwitch' in raw) {
    if (typeof raw.autoResumeKillSwitch !== 'boolean') return { ok: false, error: 'autoResumeKillSwitch must be a boolean' };
    patch.autoResumeKillSwitch = raw.autoResumeKillSwitch;
  }
  if ('maxEscalations' in raw) {
    if (!isBoundedInt(raw.maxEscalations, 0, MAX_ESCALATIONS_CAP)) {
      return { ok: false, error: `maxEscalations must be an integer between 0 and ${MAX_ESCALATIONS_CAP}` };
    }
    patch.maxEscalations = raw.maxEscalations;
  }
  if ('maxNotificationsPerCycle' in raw) {
    if (!isBoundedInt(raw.maxNotificationsPerCycle, 0, MAX_NOTIFICATIONS_CAP)) {
      return { ok: false, error: `maxNotificationsPerCycle must be an integer between 0 and ${MAX_NOTIFICATIONS_CAP}` };
    }
    patch.maxNotificationsPerCycle = raw.maxNotificationsPerCycle;
  }
  if ('timeZone' in raw) {
    if (raw.timeZone === null || raw.timeZone === '') {
      patch.timeZone = null;
    } else if (typeof raw.timeZone === 'string' && isValidTimeZone(raw.timeZone)) {
      patch.timeZone = raw.timeZone.trim();
    } else {
      return { ok: false, error: 'timeZone must be a valid IANA timezone or null' };
    }
  }
  if ('workingHours' in raw) {
    if (raw.workingHours === null) {
      patch.workingHours = null;
    } else if (
      isRecord(raw.workingHours)
      && isBoundedInt(raw.workingHours.startHour, 0, 23)
      && isBoundedInt(raw.workingHours.endHour, 0, 23)
    ) {
      patch.workingHours = { startHour: raw.workingHours.startHour, endHour: raw.workingHours.endHour };
    } else {
      return { ok: false, error: 'workingHours must be { startHour: 0-23, endHour: 0-23 } or null' };
    }
  }
  return { ok: true, patch };
}

/**
 * Computes when `targetMinutes` elapse after `anchorMs`, respecting the
 * configured IANA timezone and optional working-hour window. Reuses zonedSlot
 * and isInsideWorkingHours so DST transitions follow wall-clock rules.
 */
export function computeSlaDeadline(
  anchorMs: number,
  targetMinutes: number,
  options: { timeZone: string | null; workingHours: SlaWorkingHours | null },
): number | null {
  if (!Number.isFinite(anchorMs) || !Number.isFinite(targetMinutes) || targetMinutes <= 0) {
    return null;
  }
  const hours = options.workingHours;
  if (!hours || hours.startHour === hours.endHour) {
    return anchorMs + Math.round(targetMinutes * 60_000);
  }
  let remaining = targetMinutes;
  let at = anchorMs;
  const maxAt = anchorMs + MAX_WORKING_DAY_SCAN_MINUTES * 60_000;
  while (remaining > 0 && at < maxAt) {
    const slot = zonedSlot(at, options.timeZone);
    const inside = isInsideWorkingHours(slot.hour, hours.startHour, hours.endHour);
    const minuteStart = at - (at % 60_000);
    const stepEnd = inside
      ? minuteStart + WORKING_STEP_MINUTES * 60_000
      : minuteStart + (60 - slot.minute) * 60_000;
    const next = Math.max(at + 60_000, stepEnd);
    if (!inside) {
      at = next;
      continue;
    }
    const availableMinutes = (next - at) / 60_000;
    if (availableMinutes >= remaining) {
      return Math.round(at + remaining * 60_000);
    }
    remaining -= availableMinutes;
    at = next;
  }
  return Math.round(at);
}

export function slaSourceReasonFor(input: {
  conversationStatus: ConversationStatus;
  agentMode: AgentMode;
  assignee?: string;
  hasPendingHeldDraft: boolean;
}): SlaSourceReason | undefined {
  if (input.conversationStatus === 'resolved') return undefined;
  if (input.hasPendingHeldDraft) return 'held_draft';
  if (input.agentMode === 'human') return 'human_mode';
  if (input.conversationStatus === 'pending') return 'pending';
  if (input.assignee) return 'assigned';
  return undefined;
}

export function toChatSlaSummary(state: ConversationSlaState): ChatSlaSummary {
  const candidates = [
    state.pickupDueAt,
    state.firstResponseDueAt,
    state.resolutionDueAt,
    state.escalationDueAt,
    state.expiryDueAt,
  ].filter((v): v is number => v !== undefined && Number.isFinite(v));
  const nextDeadlineAt = candidates.length > 0 ? Math.min(...candidates) : undefined;
  return {
    stage: state.stage,
    breaches: state.breaches,
    escalationCount: state.escalationCount,
    sourceReason: state.sourceReason,
    ...(nextDeadlineAt !== undefined ? { nextDeadlineAt } : {}),
    ...(state.pickupDueAt !== undefined ? { pickupDueAt: state.pickupDueAt } : {}),
    ...(state.firstResponseDueAt !== undefined ? { firstResponseDueAt: state.firstResponseDueAt } : {}),
    ...(state.resolutionDueAt !== undefined ? { resolutionDueAt: state.resolutionDueAt } : {}),
    ...(state.escalationDueAt !== undefined ? { escalationDueAt: state.escalationDueAt } : {}),
    ...(state.expiryDueAt !== undefined ? { expiryDueAt: state.expiryDueAt } : {}),
    ...(state.autoResumedAt !== undefined ? { autoResumedAt: state.autoResumedAt } : {}),
    ...(state.resolvedAt !== undefined ? { resolvedAt: state.resolvedAt } : {}),
  };
}

function addBreach(breaches: SlaRung[], rung: SlaRung): boolean {
  if (breaches.includes(rung)) return false;
  breaches.push(rung);
  return true;
}

function highestStage(breaches: readonly SlaRung[]): SlaStage {
  if (breaches.includes('expiry')) return 'expired';
  if (breaches.includes('escalation')) return 'escalated';
  if (breaches.includes('resolution')) return 'resolution_breached';
  if (breaches.includes('first_response')) return 'first_response_breached';
  if (breaches.includes('pickup')) return 'pickup_breached';
  return 'ok';
}

function isAutoResumeAllowed(input: SlaEvaluationInput): boolean {
  return (
    input.autoResumeFlagEnabled
    && input.settings.autoResumeAutopilot
    && !input.settings.autoResumeKillSwitch
    && !input.autoResumeKillSwitchActive
    && input.agentMode === 'human'
  );
}

/**
 * Pure transition step for one conversation. Callers persist `outcome.state`,
 * claim each `notification.dedupKey` atomically before notifying, and apply
 * `shouldAutoResume` only when true (never sends any customer message).
 */
export function evaluateConversationSla(input: SlaEvaluationInput): SlaEvaluationOutcome {
  const { existing, settings, nowMs } = input;
  const sourceReason = slaSourceReasonFor(input);

  if (!sourceReason) {
    if (!existing || existing.resolvedAt !== undefined) return { state: existing, notifications: [], shouldAutoResume: false, closed: false };
    return {
      state: {
        ...existing,
        resolvedAt: nowMs,
        escalationDueAt: undefined,
        updatedAt: nowMs,
      },
      notifications: [],
      shouldAutoResume: false,
      closed: true,
    };
  }

  const clock = { timeZone: settings.timeZone, workingHours: settings.workingHours };
  const activeExisting = existing && existing.resolvedAt === undefined ? existing : undefined;
  const startedAt = activeExisting ? activeExisting.startedAt : nowMs;
  const cycleId = activeExisting ? activeExisting.cycleId : `c_${startedAt}`;
  const breaches: SlaRung[] = activeExisting ? [...activeExisting.breaches] : [];
  let escalationCount = activeExisting ? activeExisting.escalationCount : 0;
  let lastEscalatedAt = activeExisting?.lastEscalatedAt;
  let autoResumedAt = activeExisting?.autoResumedAt;

  const anchorAt = input.lastCustomerMessageAt;
  const anchorChanged = anchorAt !== undefined && anchorAt !== activeExisting?.anchorMessageAt;
  const humanRepliedSinceAnchor = anchorAt !== undefined
    && input.lastHumanReplyAt !== undefined
    && input.lastHumanReplyAt >= anchorAt;
  const humanRepliedAfterPreviousAnchor = activeExisting?.anchorMessageAt !== undefined
    && input.lastHumanReplyAt !== undefined
    && input.lastHumanReplyAt >= activeExisting.anchorMessageAt;
  if (anchorChanged && humanRepliedAfterPreviousAnchor) {
    escalationCount = 0;
  }

  const deadlineAnchor = anchorAt ?? startedAt;
  const pickedUpAt = input.assignee ? (activeExisting?.pickedUpAt ?? nowMs) : undefined;
  const firstRespondedAt = input.lastHumanReplyAt !== undefined && input.lastHumanReplyAt >= deadlineAnchor
    ? (activeExisting?.firstRespondedAt ?? input.lastHumanReplyAt)
    : undefined;

  const pickupDueAt = pickedUpAt !== undefined
    ? undefined
    : (activeExisting?.pickupDueAt ?? computeSlaDeadline(startedAt, settings.pickupTargetMinutes, clock) ?? undefined);
  const firstResponseDueAt = firstRespondedAt !== undefined
    ? undefined
    : (activeExisting?.firstResponseDueAt ?? computeSlaDeadline(deadlineAnchor, settings.firstResponseTargetMinutes, clock) ?? undefined);
  const resolutionDueAt = activeExisting?.resolutionDueAt
    ?? computeSlaDeadline(startedAt, settings.resolutionTargetMinutes, clock)
    ?? undefined;
  const expiryDueAt = activeExisting?.expiryDueAt
    ?? computeSlaDeadline(startedAt, settings.expiryTargetMinutes, clock)
    ?? undefined;

  let escalationDueAt: number | undefined;
  if (anchorAt === undefined || humanRepliedSinceAnchor || escalationCount >= settings.maxEscalations) {
    escalationDueAt = undefined;
  } else if (anchorChanged || activeExisting?.escalationDueAt === undefined) {
    escalationDueAt = computeSlaDeadline(anchorAt, settings.escalationTargetMinutes, clock) ?? undefined;
  } else {
    escalationDueAt = activeExisting.escalationDueAt;
  }

  const notifications: SlaNotificationIntent[] = [];
  let remainingBudget = Math.max(0, settings.maxNotificationsPerCycle - input.notificationsSentInCycle);
  const pushNotice = (intent: SlaNotificationIntent): void => {
    if (remainingBudget <= 0) return;
    notifications.push(intent);
    remainingBudget -= 1;
  };

  if (pickupDueAt !== undefined && nowMs >= pickupDueAt && addBreach(breaches, 'pickup')) {
    pushNotice({
      dedupKey: `sla:${input.chatId}:${cycleId}:pickup`,
      rung: 'pickup',
      stage: highestStage(breaches),
      escalationCount,
      dueAt: pickupDueAt,
    });
  }
  if (firstResponseDueAt !== undefined && nowMs >= firstResponseDueAt && addBreach(breaches, 'first_response')) {
    pushNotice({
      dedupKey: `sla:${input.chatId}:${cycleId}:first_response`,
      rung: 'first_response',
      stage: highestStage(breaches),
      escalationCount,
      dueAt: firstResponseDueAt,
    });
  }
  if (resolutionDueAt !== undefined && nowMs >= resolutionDueAt && addBreach(breaches, 'resolution')) {
    pushNotice({
      dedupKey: `sla:${input.chatId}:${cycleId}:resolution`,
      rung: 'resolution',
      stage: highestStage(breaches),
      escalationCount,
      dueAt: resolutionDueAt,
    });
  }
  if (
    escalationDueAt !== undefined
    && anchorAt !== undefined
    && !humanRepliedSinceAnchor
    && nowMs >= escalationDueAt
    && escalationCount < settings.maxEscalations
  ) {
    addBreach(breaches, 'escalation');
    escalationCount += 1;
    lastEscalatedAt = nowMs;
    const dueAt = escalationDueAt;
    escalationDueAt = escalationCount < settings.maxEscalations
      ? computeSlaDeadline(nowMs, settings.escalationStepMinutes, clock) ?? undefined
      : undefined;
    pushNotice({
      dedupKey: `sla:${input.chatId}:${cycleId}:escalation:${anchorAt}:${escalationCount}`,
      rung: 'escalation',
      stage: highestStage(breaches),
      escalationCount,
      dueAt,
    });
  }

  let shouldAutoResume = false;
  if (expiryDueAt !== undefined && nowMs >= expiryDueAt && addBreach(breaches, 'expiry')) {
    pushNotice({
      dedupKey: `sla:${input.chatId}:${cycleId}:expiry`,
      rung: 'expiry',
      stage: 'expired',
      escalationCount,
      dueAt: expiryDueAt,
    });
  }
  if (breaches.includes('expiry') && autoResumedAt === undefined && isAutoResumeAllowed(input)) {
    shouldAutoResume = true;
    autoResumedAt = nowMs;
    pushNotice({
      dedupKey: `sla:${input.chatId}:${cycleId}:auto_resume`,
      rung: 'auto_resume',
      stage: 'expired',
      escalationCount,
    });
  }

  return {
    state: {
      chatId: input.chatId,
      cycleId,
      sourceReason,
      startedAt,
      anchorMessageAt: anchorAt,
      anchorMessageId: anchorAt !== undefined ? input.lastCustomerMessageId : undefined,
      lastHumanReplyAt: input.lastHumanReplyAt,
      pickupDueAt,
      firstResponseDueAt,
      resolutionDueAt,
      escalationDueAt,
      expiryDueAt,
      pickedUpAt,
      firstRespondedAt,
      resolvedAt: undefined,
      stage: highestStage(breaches),
      breaches,
      escalationCount,
      lastEscalatedAt,
      lastNotifiedAt: activeExisting?.lastNotifiedAt,
      autoResumedAt,
      updatedAt: nowMs,
    },
    notifications,
    shouldAutoResume,
    closed: false,
  };
}
