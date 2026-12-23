import {
  parseContract,
  type ContractAuditView,
  type ContractForm,
  type ContractView,
} from './contract-form';

/** Shapes and response parsers for the CEO command panel. */

export type ExecutionMode = 'approval' | 'direct';

export interface FollowUpThread {
  id?: string;
  taskKey?: string;
  chatId: string;
  employeeName: string | null;
  taskSummary: string;
  status: 'active' | 'completed';
  state: string;
  nudgeCount: number;
  deliveryFailureCount: number;
  blockerReason: string | null;
  updatedAt: number;
  snoozedUntil: number | null;
  /** #302: set once the CEO has seen the escalation; the digest stops listing it. */
  ceoAckAt: number | null;
  /** #304: the task's contract; null keeps the free-text behaviour. */
  contract: ContractView | null;
  /** #304 remainder: the revision the employee was last briefed on. */
  contractBriefedRevision: number | null;
}

export interface RosterMember {
  id: string;
  name: string;
  role: string;
  phone: string;
  chatId: string;
  workStartHour: number;
  workEndHour: number;
  /** Who they are and what they are responsible for. */
  context: string;
}

/** Matches the server's limit on a member's context. */
export const MAX_MEMBER_CONTEXT = 2000;

export interface TeamConflict {
  id: string;
  threadChatId: string;
  summary: string;
  status: string;
  options: Array<{ key: 'A' | 'B'; label: string }>;
}

/** #465 remainder: an active executive radar alert from the CEO snapshot. */
export interface RadarAlert {
  chatId: string;
  stage: string;
  severity: string;
  severityScore: number;
  risks: Array<{ code: string; days: number }>;
  alertCount: number;
}

export const PREFIX = '/api/team-coordinator/v1/executive';
export const CEO_SETTINGS_URL = `${PREFIX}/ceo-settings`;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseThreads(value: unknown): FollowUpThread[] {
  if (!Array.isArray(value)) return [];
  const result: FollowUpThread[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.chatId !== 'string' || typeof item.taskSummary !== 'string') continue;
    result.push({
      id: typeof item.id === 'string' ? item.id : undefined,
      taskKey: typeof item.taskKey === 'string' ? item.taskKey : undefined,
      chatId: item.chatId,
      employeeName: typeof item.employeeName === 'string' ? item.employeeName : null,
      taskSummary: item.taskSummary,
      status: item.status === 'completed' ? 'completed' : 'active',
      state: typeof item.state === 'string' ? item.state : 'pending',
      nudgeCount: typeof item.nudgeCount === 'number' ? item.nudgeCount : 0,
      deliveryFailureCount: typeof item.deliveryFailureCount === 'number' ? item.deliveryFailureCount : 0,
      blockerReason: typeof item.blockerReason === 'string' ? item.blockerReason : null,
      snoozedUntil: typeof item.snoozedUntil === 'number' ? item.snoozedUntil : null,
      ceoAckAt: typeof item.ceoAckAt === 'number' ? item.ceoAckAt : null,
      contract: parseContract(item.contract),
      contractBriefedRevision: typeof item.contractBriefedRevision === 'number' ? item.contractBriefedRevision : null,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
    });
  }
  return result;
}

export function parseRoster(value: unknown): RosterMember[] {
  if (!Array.isArray(value)) return [];
  const result: RosterMember[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.phone !== 'string') continue;
    result.push({
      id: item.id,
      name: item.name,
      role: typeof item.role === 'string' ? item.role : 'team',
      phone: item.phone,
      chatId: typeof item.chatId === 'string' ? item.chatId : '',
      workStartHour: typeof item.workStartHour === 'number' ? item.workStartHour : 9,
      workEndHour: typeof item.workEndHour === 'number' ? item.workEndHour : 21,
      context: typeof item.context === 'string' ? item.context : '',
    });
  }
  return result;
}

export function parseConflicts(value: unknown): TeamConflict[] {
  if (!Array.isArray(value)) return [];
  const result: TeamConflict[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.summary !== 'string') continue;
    const options = Array.isArray(item.options)
      ? item.options.filter((o): o is { key: 'A' | 'B'; label: string } =>
          isRecord(o) && (o.key === 'A' || o.key === 'B') && typeof o.label === 'string'
        )
      : [];
    result.push({
      id: item.id,
      threadChatId: typeof item.threadChatId === 'string' ? item.threadChatId : '',
      summary: item.summary,
      status: typeof item.status === 'string' ? item.status : 'open',
      options,
    });
  }
  return result;
}

export function parseRadarAlerts(value: unknown): RadarAlert[] {
  if (!Array.isArray(value)) return [];
  const result: RadarAlert[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.chatId !== 'string') continue;
    const risks = Array.isArray(item.risks)
      ? item.risks.flatMap((risk) =>
          isRecord(risk) && typeof risk.code === 'string'
            ? [{ code: risk.code, days: typeof risk.days === 'number' ? risk.days : 0 }]
            : []
        )
      : [];
    result.push({
      chatId: item.chatId,
      stage: typeof item.stage === 'string' ? item.stage : '',
      severity: typeof item.severity === 'string' ? item.severity : 'medium',
      severityScore: typeof item.severityScore === 'number' ? item.severityScore : 0,
      risks,
      alertCount: typeof item.alertCount === 'number' ? item.alertCount : 0,
    });
  }
  return result;
}

export function isSettingsSnapshot(data: unknown): data is Record<string, unknown> {
  return isRecord(data) && (data.ceoPhone === null || typeof data.ceoPhone === 'string')
    && (data.executionMode === 'approval' || data.executionMode === 'direct')
    && typeof data.autoFollowUpEnabled === 'boolean'
    && typeof data.quietStartHour === 'number' && typeof data.quietEndHour === 'number'
    && Array.isArray(data.nudgeIntervalsMinutes) && Array.isArray(data.digestTimes)
    && Array.isArray(data.activeThreads) && Array.isArray(data.roster) && Array.isArray(data.conflicts);
}

export interface ContractEditorState {
  threadKey: string; form: ContractForm; expectedRevision: number; stale: boolean;
}

export interface ContractHistoryState {
  threadKey: string; entries: ContractAuditView[]; failed: boolean; loading: boolean;
}
