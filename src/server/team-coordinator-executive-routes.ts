import { pageQuery } from './page-query';
import type { Context, Hono } from 'hono';
import { isValidTimeZone } from '../domain/zoned-time';
import {
  isExecutiveLocale, validateTemplateOverrides, type ExecutiveTemplateOverrides
} from '../agent/team-coordinator/executive/message-templates';
import { isNotifyPolicy } from '../agent/team-coordinator/executive/reply-triage';
import type { ExecutiveRoomBindingStore } from '../agent/team-coordinator/executive/room-binding';
import type { MemoryCurator } from '../agent/team-coordinator/learning/curator';
import type { ExecutiveMemoryRepository } from '../agent/team-coordinator/learning/repository';
import { MAX_CLAIM_AUTO_ACCEPT_HOURS, MAX_CLAIM_STALE_HOURS, MAX_MEDIATION_MIN_WAIT_MINUTES, MAX_ROSTER_CONTEXT, normalizePhoneDigits, type CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';
import { mapContractUpdated, type CatalogEmission } from '../domain/event-catalog';
import type { RadarAlertRecord } from '../sales/pipeline-store';
import { isRecord } from '../domain/sqlite-values';
import { emitAuditSafely, type AuditRecorder } from '../observability/settings-audit';
import { MAX_PREFERENCE_LENGTH } from '../agent/team-coordinator/executive/owner-preferences';

export interface TeamCoordinatorExecutiveRoutesConfig {
  workspaceId: string;
  roomStore: ExecutiveRoomBindingStore;
  memoryRepo: ExecutiveMemoryRepository;
  curator: MemoryCurator;
}

const PREFIX = '/api/team-coordinator/v1/executive';
const validPhone = (value: string) => /^[+]?\d[\d ()-]*$/.test(value.trim()) && value.replace(/\D/g, '').replace(/^00/, '').length >= 8 && value.replace(/\D/g, '').replace(/^00/, '').length <= 15;
const validHour = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23;
/** #305: a stale-claim threshold is absent or whole hours inside the owner's bound. */
const validClaimStaleHours = (value: unknown) => value === undefined ||
  (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_CLAIM_STALE_HOURS);


export function registerTeamCoordinatorExecutiveRoutes(
  app: Hono,
  isVerifiedOwner: (c: Context) => boolean | Promise<boolean>,
  config?: TeamCoordinatorExecutiveRoutesConfig,
): void {
  const guard = async (c: Context): Promise<Response | undefined> => {
    if (!await isVerifiedOwner(c)) return c.json({ error: 'unauthorized' }, 401);
    if (!config) return c.json({ error: 'disabled' }, 503);
    return undefined;
  };

  app.get(`${PREFIX}/room`, async (c) => {
    const denied = await guard(c);
    if (denied || !config) return denied;
    const roomId = c.req.query('roomId');
    if (!roomId) return c.json({ error: 'invalid_room_id' }, 400);
    const binding = config.roomStore.getBinding(config.workspaceId, roomId);
    if (!binding) return c.json({ error: 'not_found' }, 404);
    return c.json(binding, 200);
  });

  app.get(`${PREFIX}/memories`, async (c) => {
    const denied = await guard(c);
    if (denied || !config) return denied;
    const projectId = c.req.query('projectId');
    if (!projectId) return c.json({ error: 'invalid_project_id' }, 400);
    const memories = config.memoryRepo.listActive({ workspaceId: config.workspaceId, projectId });
    return c.json({ memories }, 200);
  });

  app.post(`${PREFIX}/memories/:id/revoke`, async (c) => {
    const denied = await guard(c);
    if (denied || !config) return denied;
    const memoryId = c.req.param('id');
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!isRecord(body) || typeof body.expectedRevision !== 'number' || typeof body.actorId !== 'string') {
      return c.json({ error: 'invalid_request' }, 400);
    }
    config.curator.forgetMemory({
      workspaceId: config.workspaceId,
      memoryId,
      expectedRevision: body.expectedRevision,
      actorId: body.actorId,
    });
    return c.json({ ok: true, memoryId }, 200);
  });
}


export function registerCeoExecutiveSettingsRoutes(
  app: Hono,
  isVerifiedOwner: (c: Context) => boolean | Promise<boolean>,
  store?: CeoExecutiveSettingsStore,
  /** #465 remainder: active radar alerts for the CEO dashboard snapshot. */
  radarAlerts?: () => RadarAlertRecord[],
  /** #304 remainder: catalog fanout for contract edits (metadata only). */
  emitCatalog?: (emission: CatalogEmission) => void,
  /** #903: unified append-only audit log for CEO settings edits. */
  settingsAudit?: AuditRecorder,
): void {
  const guard = async (c: Context): Promise<Response | undefined> => {
    if (!await isVerifiedOwner(c)) return c.json({ error: 'unauthorized' }, 401);
    if (!store) return c.json({ error: 'disabled' }, 503);
    return undefined;
  };
  // #308: the owner sees, writes and deletes every preference for messages to the team.
  app.get(`${PREFIX}/preferences`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    c.header('Cache-Control', 'no-store');
    return c.json({ learning: store.preferences.isLearning(), preferences: store.preferences.listPreferences() }, 200);
  });

  app.put(`${PREFIX}/preferences/learning`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!isRecord(body) || typeof body.enabled !== 'boolean') return c.json({ error: 'invalid_request' }, 400);
    store.preferences.setLearning(body.enabled);
    return c.json({ learning: body.enabled }, 200);
  });

  app.put(`${PREFIX}/preferences`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const body: unknown = await c.req.json().catch(() => undefined);
    // Nothing reads a timing preference yet, so only tone and content are offered.
    if (!isRecord(body) || (body.type !== 'tone' && body.type !== 'content') || typeof body.text !== 'string' ||
      (body.employeeChatId !== undefined && body.employeeChatId !== null && typeof body.employeeChatId !== 'string')) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const text = body.text.trim();
    if (!text || text.length > MAX_PREFERENCE_LENGTH) return c.json({ error: 'invalid_preference_text' }, 400);
    // One form for an employee, the chat id drafts and edits use, whatever the owner typed.
    let employeeChatId: string | null = null;
    if (typeof body.employeeChatId === 'string' && body.employeeChatId.trim()) {
      const digits = normalizePhoneDigits(body.employeeChatId);
      if (!digits) return c.json({ error: 'invalid_employee' }, 400);
      employeeChatId = `${digits}@s.whatsapp.net`;
    }
    const preference = store.preferences.setPreference({ type: body.type, employeeChatId, text });
    return c.json({ preference }, 200);
  });

  app.delete(`${PREFIX}/preferences/:id`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    if (!store.preferences.deletePreference(c.req.param('id'))) return c.json({ error: 'not_found' }, 404);
    return c.json({ ok: true }, 200);
  });

  app.get(`${PREFIX}/followups`,async c=>{
    const denied=await guard(c);if(denied||!store)return denied;
    c.header('Cache-Control','no-store');
    const page=pageQuery(c,true),status=c.req.query('status');
    if(!page||(status!=='active'&&status!=='completed'))return c.json({error:'invalid_page'},400);
    return c.json(store.pageFollowUps(status,page.offset,page.limit));
  });
  app.get(`${PREFIX}/conflict-page`,async c=>{
    const denied=await guard(c);if(denied||!store)return denied;
    c.header('Cache-Control','no-store');
    const page=pageQuery(c,false);
    if(!page)return c.json({error:'invalid_page'},400);
    return c.json(store.pageOpenConflicts(page.offset,page.limit));
  });

  app.get(`${PREFIX}/reminders`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    c.header('Cache-Control', 'no-store');
    return c.json({ reminders: store.reminders.listPending() }, 200);
  });

  app.post(`${PREFIX}/reminders/:id/cancel`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    if (!store.reminders.cancel(c.req.param('id'))) return c.json({ error: 'not_found' }, 404);
    return c.json({ ok: true, reminders: store.reminders.listPending() }, 200);
  });

  app.get(`${PREFIX}/ceo-settings`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    return c.json({
      ...store.getSettings(),
      activeThreads: store.listFollowUpThreads(),
      roster: store.listRoster(),
      conflicts: store.listConflicts(),
      radarAlerts: radarAlerts?.() ?? [],
    }, 200);
  });

  app.put(`${PREFIX}/ceo-settings`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!isRecord(body)) return c.json({ error: 'invalid_request' }, 400);
    const ceoPhone = body.ceoPhone === null || typeof body.ceoPhone === 'string' ? body.ceoPhone : undefined;
    const executionMode = body.executionMode === 'approval' || body.executionMode === 'direct'
      ? body.executionMode
      : undefined;
    if (body.ceoPhone !== undefined && ceoPhone === undefined) {
      return c.json({ error: 'invalid_ceo_phone' }, 400);
    }
    if (body.executionMode !== undefined && executionMode === undefined) {
      return c.json({ error: 'invalid_execution_mode' }, 400);
    }
    if (typeof ceoPhone === 'string' && ceoPhone.trim() && !validPhone(ceoPhone)) return c.json({ error: 'invalid_ceo_phone' }, 400);
    if ((body.autoFollowUpEnabled !== undefined && typeof body.autoFollowUpEnabled !== 'boolean') ||
        (body.quietStartHour !== undefined && !validHour(body.quietStartHour)) ||
        (body.quietEndHour !== undefined && !validHour(body.quietEndHour)) ||
        (body.nudgeIntervalsMinutes !== undefined && (!Array.isArray(body.nudgeIntervalsMinutes) ||
          body.nudgeIntervalsMinutes.length < 1 || body.nudgeIntervalsMinutes.length > 5 ||
          !body.nudgeIntervalsMinutes.every(n => typeof n === 'number' && Number.isInteger(n) && n >= 5 && n <= 10080))) ||
        (body.digestTimes !== undefined && (!Array.isArray(body.digestTimes) || body.digestTimes.length < 1 ||
          body.digestTimes.length > 6 || !body.digestTimes.every(t => typeof t === 'string' && /^([01]?\d|2[0-3]):[0-5]\d$/.test(t.trim()))))) {
      return c.json({ error: 'invalid_schedule' }, 400);
    }
    if (body.timeZone !== undefined && body.timeZone !== null &&
        (typeof body.timeZone !== 'string' || (body.timeZone.trim() !== '' && !isValidTimeZone(body.timeZone.trim())))) {
      return c.json({ error: 'invalid_time_zone' }, 400);
    }
    const timeZone = body.timeZone === null || typeof body.timeZone === 'string' ? body.timeZone : undefined;
    // #268: message locale and owner template overrides.
    if (body.messageLocale !== undefined && !isExecutiveLocale(body.messageLocale)) {
      return c.json({ error: 'invalid_message_locale' }, 400);
    }
    const messageLocale = isExecutiveLocale(body.messageLocale) ? body.messageLocale : undefined;
    let messageTemplates: ExecutiveTemplateOverrides | undefined;
    if (body.messageTemplates !== undefined) {
      const checked = validateTemplateOverrides(body.messageTemplates);
      if (!checked.ok) return c.json({ error: 'invalid_message_template', detail: checked.error }, 400);
      messageTemplates = checked.overrides;
    }
    // #306: which employee replies reach the CEO right away.
    if (body.notifyPolicy !== undefined && !isNotifyPolicy(body.notifyPolicy)) {
      return c.json({ error: 'invalid_notify_policy' }, 400);
    }
    const notifyPolicy = isNotifyPolicy(body.notifyPolicy) ? body.notifyPolicy : undefined;
    // #295: minutes an employee waits on a colleague before the mediator steps in.
    const minWait = body.mediationMinWaitMinutes;
    if (minWait !== undefined && !(typeof minWait === 'number' && Number.isInteger(minWait)
      && minWait >= 0 && minWait <= MAX_MEDIATION_MIN_WAIT_MINUTES)) {
      return c.json({ error: 'invalid_mediation_min_wait' }, 400);
    }
    const mediationMinWaitMinutes = typeof minWait === 'number' ? minWait : undefined;
    // #305: auto-accept hours for low-criticality claims (null keeps it off) and the stale ladder.
    const autoAccept = body.claimAutoAcceptHours;
    if (autoAccept !== undefined && autoAccept !== null &&
        !(typeof autoAccept === 'number' && Number.isInteger(autoAccept) && autoAccept >= 1 && autoAccept <= MAX_CLAIM_AUTO_ACCEPT_HOURS)) {
      return c.json({ error: 'invalid_claim_auto_accept' }, 400);
    }
    const claimAutoAcceptHours = autoAccept === null || typeof autoAccept === 'number' ? autoAccept : undefined;
    if (!validClaimStaleHours(body.claimStaleRemindHours) || !validClaimStaleHours(body.claimStaleEscalateHours) || !validClaimStaleHours(body.claimStaleParkHours)) {
      return c.json({ error: 'invalid_claim_stale' }, 400);
    }
    const claimStaleRemindHours = typeof body.claimStaleRemindHours === 'number' ? body.claimStaleRemindHours : undefined;
    const claimStaleEscalateHours = typeof body.claimStaleEscalateHours === 'number' ? body.claimStaleEscalateHours : undefined;
    const claimStaleParkHours = typeof body.claimStaleParkHours === 'number' ? body.claimStaleParkHours : undefined;
    const autoFollowUpEnabled = typeof body.autoFollowUpEnabled === 'boolean' ? body.autoFollowUpEnabled : undefined;
    const quietStartHour = typeof body.quietStartHour === 'number' ? body.quietStartHour : undefined;
    const quietEndHour = typeof body.quietEndHour === 'number' ? body.quietEndHour : undefined;
    const nudgeIntervalsMinutes = Array.isArray(body.nudgeIntervalsMinutes)
      ? body.nudgeIntervalsMinutes.filter((n): n is number => typeof n === 'number')
      : undefined;
    const digestTimes = Array.isArray(body.digestTimes)
      ? body.digestTimes.filter((s): s is string => typeof s === 'string')
      : undefined;

    try {
      const before = store.getSettings();
      const updated = store.updateSettings({
        ceoPhone,
        executionMode,
        autoFollowUpEnabled,
        quietStartHour,
        quietEndHour,
        nudgeIntervalsMinutes,
        digestTimes,
        timeZone,
        messageLocale,
        messageTemplates,
        notifyPolicy,
        mediationMinWaitMinutes,
        claimAutoAcceptHours,
        claimStaleRemindHours,
        claimStaleEscalateHours,
        claimStaleParkHours,
      });
      emitAuditSafely(settingsAudit, {
        actor: 'owner',
        resourceType: 'settings',
        resourceId: 'ceo-settings',
        action: 'update',
        before,
        after: updated,
        summary: 'CEO executive settings',
      });
      return c.json({
        ...updated,
        activeThreads: store.listFollowUpThreads(),
        roster: store.listRoster(),
        conflicts: store.listConflicts(),
      }, 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'invalid_ceo_phone' }, 400);
    }
  });

  app.get(`${PREFIX}/roster`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    return c.json({ roster: store.listRoster() }, 200);
  });

  app.put(`${PREFIX}/roster`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!isRecord(body) || typeof body.name !== 'string' || typeof body.phone !== 'string' || !validPhone(body.phone)) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    if (body.context !== undefined && (typeof body.context !== 'string' || body.context.length > MAX_ROSTER_CONTEXT)) {
      return c.json({ error: `context must be text up to ${MAX_ROSTER_CONTEXT} characters` }, 400);
    }
    try {
      const member = store.upsertRosterMember({
        id: typeof body.id === 'string' ? body.id : undefined,
        name: body.name,
        role: typeof body.role === 'string' ? body.role : 'team',
        phone: body.phone,
        aliases: Array.isArray(body.aliases) ? body.aliases.filter((a): a is string => typeof a === 'string') : undefined,
        workStartHour: typeof body.workStartHour === 'number' ? body.workStartHour : undefined,
        workEndHour: typeof body.workEndHour === 'number' ? body.workEndHour : undefined,
        context: typeof body.context === 'string' ? body.context : undefined,
      });
      return c.json({ member, roster: store.listRoster() }, 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'invalid_roster_member' }, 400);
    }
  });

  app.delete(`${PREFIX}/roster/:id`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const deleted = store.deleteRosterMember(c.req.param('id'));
    return deleted ? c.json({ ok: true, roster: store.listRoster() }, 200) : c.json({ error: 'not_found' }, 404);
  });

  // #307: the owner's priorities. The digest ranks work by them, so they are owner data, not a model guess.
  app.get(`${PREFIX}/priorities`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    c.header('Cache-Control', 'no-store');
    return c.json({ priorities: store.priorities.list(), live: store.listPriorities() }, 200);
  });

  app.put(`${PREFIX}/priorities`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!isRecord(body) || !Array.isArray(body.priorities)) return c.json({ error: 'invalid_request' }, 400);
    const inputs: { id?: string; title: string; endsAt: number | null }[] = [];
    for (const entry of body.priorities) {
      if (!isRecord(entry) || typeof entry.title !== 'string') return c.json({ error: 'invalid_request' }, 400);
      if (entry.endsAt !== undefined && entry.endsAt !== null && (typeof entry.endsAt !== 'number' || !Number.isFinite(entry.endsAt))) {
        return c.json({ error: 'invalid_ends_at' }, 400);
      }
      inputs.push({
        id: typeof entry.id === 'string' ? entry.id : undefined,
        title: entry.title,
        endsAt: typeof entry.endsAt === 'number' ? entry.endsAt : null,
      });
    }
    try {
      return c.json({ priorities: store.replacePriorities(inputs) }, 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'invalid_priorities' }, 400);
    }
  });

  // #307: file one task under a priority, or untag it.
  app.post(`${PREFIX}/followups/:chatId/priority`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!isRecord(body) || (body.priorityId !== null && typeof body.priorityId !== 'string')) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const thread = store.getFollowUpThread(c.req.param('chatId'));
    if (!thread) return c.json({ error: 'not_found' }, 404);
    try {
      const updated = store.setThreadPriority(thread.id, body.priorityId === null ? null : body.priorityId);
      if (!updated) return c.json({ error: 'not_found' }, 404);
      return c.json({ thread: updated, activeThreads: store.listFollowUpThreads() }, 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'invalid_priority' }, 400);
    }
  });

  app.post(`${PREFIX}/followups/:chatId/snooze`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const idOrChatId = c.req.param('chatId');
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!isRecord(body) || (body.hours !== undefined && (typeof body.hours !== 'number' || !Number.isInteger(body.hours) || body.hours < 1 || body.hours > 168))) return c.json({ error: 'invalid_snooze_hours' }, 400);
    const hours = typeof body.hours === 'number' ? body.hours : 24;
    const thread = store.getFollowUpThread(idOrChatId);
    if (!thread) return c.json({ error: 'not_found' }, 404);
    if (thread.status !== 'active') return c.json({ error: 'followup_not_active' }, 409);
    const now = Date.now();
    const updated = store.updateFollowUpThreadState(thread.id, {
      snoozedUntil: now + hours * 60 * 60_000,
      ceoAckAt: thread.state === 'escalated' ? now : undefined,
    }, now);
    if (!updated) return c.json({ error: 'not_found' }, 404);
    return c.json({ thread: updated, activeThreads: store.listFollowUpThreads() }, 200);
  });

  app.post(`${PREFIX}/followups/:chatId/complete`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const idOrChatId = c.req.param('chatId');
    const thread = store.getFollowUpThread(idOrChatId);
    if (!thread) return c.json({ error: 'not_found' }, 404);
    const updated = store.updateFollowUpThreadState(thread.id, {
      status: 'completed',
      state: 'completed',
      nextNudgeAt: null,
    });
    if (!updated) return c.json({ error: 'not_found' }, 404);
    // #305: a completion recorded directly by the owner leaves the same audit row as a verified one.
    store.recordManualCompletion(thread.id, updated.completedAt ?? Date.now());
    return c.json({ thread: updated, activeThreads: store.listFollowUpThreads() }, 200);
  });

  // #305: the claim audit for one task — who claimed, who verified, and what was decided.
  app.get(`${PREFIX}/followups/:chatId/completion-claims`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const thread = store.getFollowUpThread(c.req.param('chatId'));
    if (!thread) return c.json({ error: 'not_found' }, 404);
    return c.json({ claims: store.listCompletionClaims(thread.id) }, 200);
  });

  // #302: the CEO has seen an escalation. It leaves the digest's decision list; the task stays open.
  app.post(`${PREFIX}/followups/:chatId/acknowledge`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const idOrChatId = c.req.param('chatId');
    const thread = store.getFollowUpThread(idOrChatId);
    if (!thread) return c.json({ error: 'not_found' }, 404);
    if (thread.status !== 'active' || thread.state !== 'escalated') {
      return c.json({ error: 'followup_not_escalated' }, 409);
    }
    if (!store.acknowledgeFollowUpThread(thread.id)) {
      return c.json({ error: 'followup_not_escalated' }, 409);
    }
    return c.json({ thread: store.getFollowUpThread(thread.id), activeThreads: store.listFollowUpThreads() }, 200);
  });

  // #304 remainder: the CEO edits a delegation contract from the panel. The store validates,
  // fences by the revision the editor saw, audits, and reschedules; the route only maps outcomes.
  app.put(`${PREFIX}/followups/:chatId/contract`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!isRecord(body) || typeof body.expectedRevision !== 'number' || !isRecord(body.contract)) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const thread = store.getFollowUpThread(c.req.param('chatId'));
    if (!thread) return c.json({ error: 'not_found' }, 404);
    const result = store.editDelegationContract(thread.id, body.contract, body.expectedRevision);
    if (result.kind === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (result.kind === 'invalid') return c.json({ error: result.error }, 400);
    if (result.kind === 'conflict') {
      return c.json({ error: 'contract_revision_conflict', currentRevision: result.currentRevision }, 409);
    }
    const contract = result.thread.contract;
    if (contract) {
      emitCatalog?.(mapContractUpdated({
        chatId: result.thread.chatId,
        taskKey: result.thread.taskKey,
        revision: result.revision,
        previousRevision: result.previousRevision,
        changedFields: result.changedFields,
        criticality: contract.criticality,
        authority: contract.authority,
      }));
    }
    return c.json({
      thread: result.thread,
      revision: result.revision,
      previousRevision: result.previousRevision,
      changedFields: result.changedFields,
      activeThreads: store.listFollowUpThreads(),
    }, 200);
  });

  // #304 remainder: the contract audit trail the panel renders under the editor.
  app.get(`${PREFIX}/followups/:chatId/contract-history`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    c.header('Cache-Control', 'no-store');
    const thread = store.getFollowUpThread(c.req.param('chatId'));
    if (!thread) return c.json({ error: 'not_found' }, 404);
    return c.json({ history: store.listContractHistory(thread.id) }, 200);
  });

  app.get(`${PREFIX}/conflicts`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    return c.json({ conflicts: store.listConflicts() }, 200);
  });

  app.post(`${PREFIX}/conflicts/:id/resolve`, async (c) => {
    const denied = await guard(c);
    if (denied || !store) return denied;
    const body: unknown = await c.req.json().catch(() => undefined);
    const resolution = isRecord(body) && typeof body.resolution === 'string' ? body.resolution.trim() : '';
    if (!resolution) return c.json({ error: 'invalid_resolution' }, 400);
    const conflict = store.getConflict(c.req.param('id'));
    if (!conflict) return c.json({ error: 'not_found' }, 404);
    if (conflict.status !== 'open' && conflict.status !== 'escalated_to_ceo') return c.json({ error: 'conflict_not_open' }, 409);
    const updated = store.resolveConflict(c.req.param('id'), 'resolved', resolution);
    if (!updated) return c.json({ error: 'not_found' }, 404);
    return c.json({ conflict: updated, conflicts: store.listConflicts() }, 200);
  });
}
