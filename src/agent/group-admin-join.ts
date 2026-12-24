import {
  DECISION_CLAIM_TTL_MS,
  MAX_AUTO_APPROVE_DELAY_MS,
  MAX_AUTO_DECISIONS_PER_HOUR,
  MAX_POLICY_LIST_ENTRIES,
  type GroupAdminAction,
  type GroupJoinPolicyRecord,
  type GroupRecord,
} from '../domain/group-store';
import {
  mapGroupJoinPolicyChanged,
  mapGroupJoinRequestDecided,
  mapGroupJoinRequestReceived,
} from '../domain/event-catalog';
import {
  MAX_PARTICIPANTS_PER_CALL,
  normalizeParticipantJid,
  normalizeParticipantResults,
  type GroupJoinRequestAction,
  type GroupJoinRequestEventInfo,
  type GroupJoinRequestInfo,
  type GroupJoinRequestMethod,
} from '../transport/group-admin';
import { describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';
import {
  GroupAdminError,
  POLICY_METHODS,
  chunkJids,
  invalidPolicy,
} from './group-admin-helpers';
import {
  type GroupJoinDecisionResult,
  type GroupJoinPolicyPatch,
  type GroupJoinPolicyResult,
  type GroupJoinRequestsResult,
  type GroupParticipantOutcome,
} from './group-admin-types';
import { GroupAdminCore } from './group-admin-core';

/** #501 slices 3 and 4: the join-request queue and its auto-approve policy. */
export class GroupJoinAdmin extends GroupAdminCore {
  // #501 slice 3: the join-request queue. Reads and decisions are
  // admin-only (WhatsApp only serves the approval queue to admins, and a
  // decision admits or refuses a person). The poll is authoritative; the
  // Baileys event is a fast path between polls. Decisions claim their rows
  // (generation-fenced) before touching the transport, so concurrent
  // deciders refuse instead of deciding twice, and any transport failure
  // releases the claim with the request still pending — an unknown outcome
  // never reads as a decision.

  async listJoinRequests(
    groupId: string,
    options: { refresh?: boolean; includeResolved?: boolean } = {},
  ): Promise<GroupJoinRequestsResult> {
    const record = await this.requireAdmin(groupId);
    const stored = this.deps.store.listJoinRequests(record.groupId, {
      includeResolved: options.includeResolved,
    });
    if (!options.refresh) {
      return {
        requests: stored,
        pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
        refreshed: false, newCount: 0, resolvedCount: 0, autoApproved: 0, autoRejected: 0,
      };
    }
    let polled: GroupJoinRequestInfo[];
    try {
      polled = await this.deps.transport.listGroupJoinRequests(record.groupId);
    } catch (error) {
      this.adminAudit(record.groupId, 'join_requests_refresh', 'transport_failed');
      // Stale beats absent once any queue state exists; a failed first poll
      // (no rows, no earlier successful refresh) fails closed.
      const hadQueue = stored.length > 0
        || this.deps.store.listJoinRequests(record.groupId, { includeResolved: true }).length > 0
        || this.deps.store.listAdminAudit(record.groupId)
          .some((entry) => entry.action === 'join_requests_refresh' && entry.outcome === 'done');
      if (!hadQueue) {
        throw new GroupAdminError('transport_failed', `Join-request poll failed: ${describeErrorDetail(error)}`);
      }
      logEvent('warn', 'group_join_requests_poll_failed_serving_stale', {
        chat: hashChatId(record.groupId),
        error: describeErrorDetail(error),
      });
      return {
        requests: stored,
        pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
        refreshed: false, newCount: 0, resolvedCount: 0, autoApproved: 0, autoRejected: 0,
      };
    }
    const { newCount, resolvedCount } = this.deps.store.reconcileJoinRequests(
      record.groupId, polled, this.now(),
    );
    const pendingBeforePolicy = this.deps.store.pendingJoinRequestCount(record.groupId);
    this.adminAudit(
      record.groupId, 'join_requests_refresh', 'done', [], `${pendingBeforePolicy} pending, ${newCount} new`,
    );
    if (newCount > 0) {
      this.emit(mapGroupJoinRequestReceived({ groupId: record.groupId, newCount, pendingCount: pendingBeforePolicy }));
    }
    // #501 slice 4: ingestion is a policy evaluation point. A policy
    // failure never fails the poll — requests stay pending for manual review.
    const { autoApproved, autoRejected } = await this.evaluateJoinPolicyGuarded(record);
    return {
      requests: this.deps.store.listJoinRequests(record.groupId, {
        includeResolved: options.includeResolved,
      }),
      pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
      refreshed: true, newCount, resolvedCount, autoApproved, autoRejected,
    };
  }

  async decideJoinRequests(
    groupId: string,
    action: GroupJoinRequestAction,
    participants: readonly string[],
    options: { source: 'mcp' | 'ui' },
  ): Promise<GroupJoinDecisionResult> {
    const record = await this.requireAdmin(groupId);
    const auditAction: GroupAdminAction = action === 'approve' ? 'join_approve' : 'join_reject';
    const { accepted, refused } = this.screenJoinRequests(participants, action, record);
    if (accepted.length === 0) {
      this.adminAudit(record.groupId, auditAction, 'all_refused', [], refused.map((entry) => entry.reason).join(','));
      return {
        results: refused.map((entry) => ({ jid: entry.jid, outcome: 'refused' as const, reason: entry.reason })),
        requests: this.deps.store.listJoinRequests(record.groupId),
        pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
      };
    }
    this.takeMutationSlot(record.groupId);
    const execution = await this.executeJoinDecision(record, action, accepted, {
      actor: 'owner', auditAction, outcomeSource: options.source, detailPrefix: '',
    });
    for (const jid of execution.unclaimed) refused.push({ jid, reason: 'decision_in_flight' });
    if (execution.claimed.length === 0) {
      this.adminAudit(record.groupId, auditAction, 'all_refused', [], 'decision_in_flight');
    }
    if (action === 'approve' && execution.succeeded > 0) {
      // Approvals change the roster; refresh it so later guards see the new members.
      await this.refreshAfterMutation(record.groupId);
    }
    return {
      results: [
        ...refused.map((entry) => ({ jid: entry.jid, outcome: 'refused' as const, reason: entry.reason })),
        ...execution.outcomes,
      ],
      requests: this.deps.store.listJoinRequests(record.groupId),
      pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
    };
  }

  /**
   * The one decision path manual and policy deciders share (#501 slice 4):
   * claim (generation-fenced) → transport → finalize or release → audit →
   * count-only catalog event. A transport throw releases every claim and
   * rethrows as transport_failed; per-request failures stay pending.
   */
  private async executeJoinDecision(
    record: GroupRecord,
    action: GroupJoinRequestAction,
    candidates: readonly string[],
    options: {
      actor: 'owner' | 'policy';
      auditAction: GroupAdminAction;
      outcomeSource: string;
      detailPrefix: string;
    },
  ): Promise<{
    claimed: string[];
    unclaimed: string[];
    outcomes: GroupParticipantOutcome[];
    succeeded: number;
    failed: number;
  }> {
    const claimed = this.deps.store.claimJoinRequests(record.groupId, candidates, action, this.now());
    const unclaimed = candidates.filter((jid) => !claimed.includes(jid));
    if (claimed.length === 0) {
      return { claimed, unclaimed, outcomes: [], succeeded: 0, failed: 0 };
    }
    let transportResults: Array<{ jid: string; status: string }>;
    try {
      transportResults = await this.deps.transport.updateGroupJoinRequests(record.groupId, claimed, action);
    } catch (error) {
      this.deps.store.releaseJoinRequestClaims(record.groupId, claimed);
      this.adminAudit(record.groupId, options.auditAction, 'transport_failed', claimed, options.detailPrefix.trim());
      throw new GroupAdminError('transport_failed', `Join-request ${action} failed: ${describeErrorDetail(error)}`);
    }
    const normalized = normalizeParticipantResults(transportResults, claimed);
    const succeededJids = normalized.filter((entry) => entry.ok).map((entry) => entry.jid);
    const failedEntries = normalized.filter((entry) => !entry.ok);
    this.deps.store.finalizeJoinRequestDecisions(
      record.groupId, succeededJids, action, this.now(), options.actor,
    );
    for (const entry of failedEntries) {
      this.deps.store.releaseJoinRequestClaims(record.groupId, [entry.jid], entry.status);
    }
    this.adminAudit(
      record.groupId, options.auditAction,
      failedEntries.length === 0 ? `done:${options.outcomeSource}` : `partial:${options.outcomeSource}`,
      claimed, `${options.detailPrefix}${succeededJids.length}/${claimed.length} ok`,
    );
    this.emit(mapGroupJoinRequestDecided({
      groupId: record.groupId, action,
      requested: claimed.length, succeeded: succeededJids.length, failed: failedEntries.length,
      pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
      actor: options.actor,
    }));
    return {
      claimed,
      unclaimed,
      outcomes: normalized.map((entry) => entry.ok
        ? { jid: entry.jid, outcome: 'ok' as const, status: entry.status }
        : { jid: entry.jid, outcome: 'failed' as const, status: entry.status }),
      succeeded: succeededJids.length,
      failed: failedEntries.length,
    };
  }

  /** Baileys 'group.join-request' fast path; never throws into the socket handler. */
  async ingestJoinRequestEvent(event: GroupJoinRequestEventInfo): Promise<void> {
    const validGroupId = this.validGroup(event.groupId);
    const { created } = this.deps.store.ingestJoinRequestEvent({
      groupId: validGroupId,
      participantJid: event.participantJid,
      ...(event.participantLid !== undefined ? { participantLid: event.participantLid } : {}),
      action: event.action,
      ...(event.method !== undefined ? { method: event.method } : {}),
      now: this.now(),
    });
    if (created) {
      this.emit(mapGroupJoinRequestReceived({
        groupId: validGroupId,
        newCount: 1,
        pendingCount: this.deps.store.pendingJoinRequestCount(validGroupId),
      }));
      // #501 slice 4: the event path is also a policy evaluation point.
      // Evaluation needs a fresh-enough admin record; without one it is
      // skipped (fail closed) and the next poll evaluates instead.
      try {
        const record = await this.requireAdmin(validGroupId);
        await this.evaluateJoinPolicyGuarded(record);
      } catch (error) {
        logEvent('warn', 'group_join_policy_eval_skipped', {
          chat: hashChatId(validGroupId),
          error: describeErrorDetail(error),
        });
      }
    }
  }

  // #501 slice 4: owner-configured auto-policies. OFF by default; every
  // guard fails closed (a held request stays pending for manual review).
  // Precedence per request: denylist rejection → opt-out refusal (always
  // wins over auto-approve) → self / already-participant / method / delay /
  // live-claim holds → allowlist-or-all approval, all under an hourly
  // auto-decision budget counted from durable policy decisions. Auto
  // decisions execute through executeJoinDecision, so claim fencing against
  // manual deciders is identical by construction.

  async getJoinPolicy(groupId: string): Promise<GroupJoinPolicyRecord> {
    const record = await this.requireAdmin(groupId);
    return this.deps.store.getJoinPolicy(record.groupId);
  }

  async updateJoinPolicy(
    groupId: string,
    patch: GroupJoinPolicyPatch,
    source: 'mcp' | 'ui',
  ): Promise<GroupJoinPolicyResult> {
    const record = await this.requireAdmin(groupId);
    const current = this.deps.store.getJoinPolicy(record.groupId);
    const { merged, changedFields } = this.validateJoinPolicyPatch(current, patch);
    if (changedFields.length === 0) {
      throw new GroupAdminError('invalid_policy', 'policy patch changes nothing');
    }
    const policy = this.deps.store.saveJoinPolicy(merged, this.now(), source);
    this.adminAudit(record.groupId, 'join_policy_update', `done:${source}`, [], changedFields.join(','));
    this.emit(mapGroupJoinPolicyChanged({
      groupId: record.groupId, changedFields, revision: policy.revision,
    }));
    // Saving evaluates the existing backlog under the new policy.
    const { autoApproved, autoRejected } = await this.evaluateJoinPolicyGuarded(record);
    return {
      policy, changedFields, autoApproved, autoRejected,
      pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
    };
  }

  private validateJoinPolicyPatch(
    current: GroupJoinPolicyRecord,
    patch: GroupJoinPolicyPatch,
  ): { merged: GroupJoinPolicyRecord; changedFields: string[] } {
    const merged: GroupJoinPolicyRecord = { ...current };
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw invalidPolicy('enabled must be a boolean');
      merged.enabled = patch.enabled;
    }
    if (patch.autoApprove !== undefined) {
      if (patch.autoApprove !== 'none' && patch.autoApprove !== 'allowlist' && patch.autoApprove !== 'all') {
        throw invalidPolicy('autoApprove must be none, allowlist, or all');
      }
      merged.autoApprove = patch.autoApprove;
    }
    if (patch.autoRejectDenylist !== undefined) {
      if (typeof patch.autoRejectDenylist !== 'boolean') throw invalidPolicy('autoRejectDenylist must be a boolean');
      merged.autoRejectDenylist = patch.autoRejectDenylist;
    }
    if (patch.allowlist !== undefined) merged.allowlist = this.normalizePolicyList(patch.allowlist, 'allowlist');
    if (patch.denylist !== undefined) merged.denylist = this.normalizePolicyList(patch.denylist, 'denylist');
    if (patch.approveMethods !== undefined) {
      if (!Array.isArray(patch.approveMethods) || patch.approveMethods.length === 0) {
        throw invalidPolicy('approveMethods must list at least one request method');
      }
      const methods: GroupJoinRequestMethod[] = [];
      for (const entry of patch.approveMethods) {
        const method = POLICY_METHODS.find((candidate) => candidate === entry);
        if (method === undefined) throw invalidPolicy('approveMethods must be invite_link, linked_group_join, or non_admin_add');
        if (!methods.includes(method)) methods.push(method);
      }
      merged.approveMethods = methods;
    }
    if (patch.maxAutoDecisionsPerHour !== undefined) {
      if (!Number.isInteger(patch.maxAutoDecisionsPerHour)
        || patch.maxAutoDecisionsPerHour < 1
        || patch.maxAutoDecisionsPerHour > MAX_AUTO_DECISIONS_PER_HOUR) {
        throw invalidPolicy(`maxAutoDecisionsPerHour must be an integer between 1 and ${MAX_AUTO_DECISIONS_PER_HOUR}`);
      }
      merged.maxAutoDecisionsPerHour = patch.maxAutoDecisionsPerHour;
    }
    if (patch.autoApproveDelayMs !== undefined) {
      if (!Number.isInteger(patch.autoApproveDelayMs)
        || patch.autoApproveDelayMs < 0
        || patch.autoApproveDelayMs > MAX_AUTO_APPROVE_DELAY_MS) {
        throw invalidPolicy(`autoApproveDelayMs must be an integer between 0 and ${MAX_AUTO_APPROVE_DELAY_MS}`);
      }
      merged.autoApproveDelayMs = patch.autoApproveDelayMs;
    }
    const allow = new Set(merged.allowlist);
    if (merged.denylist.some((jid) => allow.has(jid))) {
      throw invalidPolicy('a JID cannot be on both the allowlist and the denylist');
    }
    const changedFields: string[] = [];
    if (merged.enabled !== current.enabled) changedFields.push('enabled');
    if (merged.autoApprove !== current.autoApprove) changedFields.push('autoApprove');
    if (merged.autoRejectDenylist !== current.autoRejectDenylist) changedFields.push('autoRejectDenylist');
    if (JSON.stringify(merged.allowlist) !== JSON.stringify(current.allowlist)) changedFields.push('allowlist');
    if (JSON.stringify(merged.denylist) !== JSON.stringify(current.denylist)) changedFields.push('denylist');
    if (JSON.stringify(merged.approveMethods) !== JSON.stringify(current.approveMethods)) changedFields.push('approveMethods');
    if (merged.maxAutoDecisionsPerHour !== current.maxAutoDecisionsPerHour) changedFields.push('maxAutoDecisionsPerHour');
    if (merged.autoApproveDelayMs !== current.autoApproveDelayMs) changedFields.push('autoApproveDelayMs');
    return { merged, changedFields };
  }

  private normalizePolicyList(value: readonly string[], field: string): string[] {
    if (!Array.isArray(value) || value.length > MAX_POLICY_LIST_ENTRIES) {
      throw new GroupAdminError('invalid_policy', `${field} must list at most ${MAX_POLICY_LIST_ENTRIES} JIDs`);
    }
    const normalized: string[] = [];
    for (const raw of value) {
      const jid = normalizeParticipantJid(raw);
      if (jid === undefined) {
        throw new GroupAdminError('invalid_policy', `${field} entries must be direct WhatsApp JIDs`);
      }
      if (!normalized.includes(jid)) normalized.push(jid);
    }
    return normalized;
  }

  /**
   * Policy evaluation that can never fail its caller: holds and failures stay pending. #869: runs for
   * one group take turns, so a run that overlaps another reads the hourly budget after the earlier
   * run's decisions are recorded and cannot take the group past the cap.
   */
  private evaluateJoinPolicyGuarded(
    record: GroupRecord,
  ): Promise<{ autoApproved: number; autoRejected: number }> {
    const previous = this.joinPolicyRuns.get(record.groupId) ?? Promise.resolve();
    const run = previous.then(() => this.evaluateJoinPolicySafely(record));
    this.joinPolicyRuns.set(record.groupId, run);
    void run.finally(() => {
      if (this.joinPolicyRuns.get(record.groupId) === run) this.joinPolicyRuns.delete(record.groupId);
    });
    return run;
  }

  private async evaluateJoinPolicySafely(
    record: GroupRecord,
  ): Promise<{ autoApproved: number; autoRejected: number }> {
    try {
      return await this.evaluateJoinPolicy(record);
    } catch (error) {
      this.adminAudit(record.groupId, 'join_policy_eval', 'failed', [], describeErrorDetail(error).slice(0, 120));
      logEvent('warn', 'group_join_policy_eval_failed', {
        chat: hashChatId(record.groupId),
        error: describeErrorDetail(error),
      });
      return { autoApproved: 0, autoRejected: 0 };
    }
  }

  private async evaluateJoinPolicy(
    record: GroupRecord,
  ): Promise<{ autoApproved: number; autoRejected: number }> {
    const policy = this.deps.store.getJoinPolicy(record.groupId);
    if (!policy.enabled) return { autoApproved: 0, autoRejected: 0 };
    const now = this.now();
    const pending = this.deps.store.listJoinRequests(record.groupId, { limit: 500 });
    if (pending.length === 0) return { autoApproved: 0, autoRejected: 0 };
    const holds = new Map<string, number>();
    const hold = (reason: string): void => { holds.set(reason, (holds.get(reason) ?? 0) + 1); };
    let budget = policy.maxAutoDecisionsPerHour
      - this.deps.store.countAutoDecisions(record.groupId, now - 60 * 60 * 1000);
    if (budget <= 0) {
      this.adminAudit(
        record.groupId, 'join_policy_eval', 'held', [],
        `r${policy.revision} rate_limited:${pending.length}`,
      );
      return { autoApproved: 0, autoRejected: 0 };
    }
    const allowlist = new Set(policy.allowlist);
    const denylist = new Set(policy.denylist);
    const self = this.selfJidSet();
    const roster = new Set(record.participants.map((entry) => entry.jid));
    const rosterComplete = record.participantCount <= record.participants.length;
    const rejectBatch: string[] = [];
    const approveBatch: Array<{ jid: string; rule: string }> = [];
    for (const request of pending) {
      if (policy.autoRejectDenylist && denylist.has(request.jid)) {
        rejectBatch.push(request.jid);
        continue;
      }
      const candidate = policy.autoApprove === 'all'
        || (policy.autoApprove === 'allowlist' && allowlist.has(request.jid));
      if (!candidate) continue;
      if (self.has(request.jid)) { hold('self_protection'); continue; }
      if (rosterComplete && roster.has(request.jid)) { hold('already_participant'); continue; }
      // An opt-out refusal always wins over auto-approve: admitting an
      // opted-out contact would put them in a group this number speaks in.
      if (this.deps.isOptedOut(request.jid)) { hold('opted_out'); continue; }
      // A narrowed method list also holds unknown-method requests (the
      // method cannot be verified against the owner's restriction); with
      // the full method set there is no restriction to verify against.
      const methodsRestricted = policy.approveMethods.length < POLICY_METHODS.length;
      if (methodsRestricted && (request.method === undefined || !policy.approveMethods.includes(request.method))) {
        hold('method');
        continue;
      }
      if (now - request.requestedAt < policy.autoApproveDelayMs) { hold('delay'); continue; }
      if (request.claimedAt !== undefined && now - request.claimedAt <= DECISION_CLAIM_TTL_MS) {
        hold('decision_in_flight');
        continue;
      }
      approveBatch.push({
        jid: request.jid,
        rule: policy.autoApprove === 'all' ? 'all' : 'allowlist',
      });
    }
    // The hourly budget caps total auto decisions; denylist rejections
    // (the safety rule) spend it first.
    const budgetedRejects = rejectBatch.slice(0, budget);
    budget -= budgetedRejects.length;
    const budgetedApprovals = approveBatch.slice(0, Math.max(0, budget));
    const overBudget = (rejectBatch.length - budgetedRejects.length)
      + (approveBatch.length - budgetedApprovals.length);
    if (overBudget > 0) holds.set('rate_limited', (holds.get('rate_limited') ?? 0) + overBudget);

    let autoApproved = 0;
    let autoRejected = 0;
    let transportFailed = false;
    for (const chunk of chunkJids(budgetedRejects)) {
      try {
        const execution = await this.executeJoinDecision(record, 'reject', chunk, {
          actor: 'policy', auditAction: 'join_auto_reject', outcomeSource: 'policy',
          detailPrefix: `r${policy.revision} denylist `,
        });
        autoRejected += execution.succeeded;
        if (execution.unclaimed.length > 0) holds.set('decision_in_flight', (holds.get('decision_in_flight') ?? 0) + execution.unclaimed.length);
      } catch {
        transportFailed = true;
        break;
      }
    }
    if (!transportFailed) {
      for (const chunk of chunkJids(budgetedApprovals.map((entry) => entry.jid))) {
        const rules = [...new Set(budgetedApprovals
          .filter((entry) => chunk.includes(entry.jid)).map((entry) => entry.rule))].join('+');
        try {
          const execution = await this.executeJoinDecision(record, 'approve', chunk, {
            actor: 'policy', auditAction: 'join_auto_approve', outcomeSource: 'policy',
            detailPrefix: `r${policy.revision} ${rules} `,
          });
          autoApproved += execution.succeeded;
          if (execution.unclaimed.length > 0) holds.set('decision_in_flight', (holds.get('decision_in_flight') ?? 0) + execution.unclaimed.length);
        } catch {
          transportFailed = true;
          break;
        }
      }
    }
    if (holds.size > 0) {
      const detail = [...holds.entries()].map(([reason, count]) => `${reason}:${count}`).join(' ');
      this.adminAudit(record.groupId, 'join_policy_eval', 'held', [], `r${policy.revision} ${detail}`);
    }
    if (autoApproved > 0) {
      await this.refreshAfterMutation(record.groupId);
    }
    return { autoApproved, autoRejected };
  }

  /**
   * Per-request pre-checks that never reach the transport: malformed JIDs,
   * self, already-participant (approve), opted-out approvals (admitting
   * someone who opted out of this number's messages would put them in a
   * group this number speaks in; rejecting them sends nothing and stays
   * allowed), requests that are not pending, and live decision claims.
   */
  private screenJoinRequests(
    participants: readonly string[],
    action: GroupJoinRequestAction,
    record: GroupRecord,
  ): { accepted: string[]; refused: Array<{ jid: string; reason: string }> } {
    if (!Array.isArray(participants) || participants.length === 0 || participants.length > MAX_PARTICIPANTS_PER_CALL) {
      throw new GroupAdminError('invalid_participant', `participants must list 1-${MAX_PARTICIPANTS_PER_CALL} JIDs`);
    }
    const self = this.selfJidSet();
    const roster = new Set(record.participants.map((entry) => entry.jid));
    const rosterComplete = record.participantCount <= record.participants.length;
    const accepted: string[] = [];
    const refused: Array<{ jid: string; reason: string }> = [];
    const seen = new Set<string>();
    for (const raw of participants) {
      const jid = normalizeParticipantJid(raw);
      if (jid === undefined) {
        refused.push({ jid: typeof raw === 'string' ? raw.slice(0, 64) : 'invalid', reason: 'invalid_participant' });
        continue;
      }
      if (seen.has(jid)) continue;
      seen.add(jid);
      if (self.has(jid)) {
        refused.push({ jid, reason: 'self_protection' });
        continue;
      }
      if (action === 'approve' && rosterComplete && roster.has(jid)) {
        refused.push({ jid, reason: 'already_participant' });
        continue;
      }
      if (action === 'approve' && this.deps.isOptedOut(jid)) {
        refused.push({ jid, reason: 'recipient_opted_out' });
        continue;
      }
      const queued = this.deps.store.getJoinRequest(record.groupId, jid);
      if (!queued || queued.status !== 'pending') {
        refused.push({ jid, reason: 'not_pending' });
        continue;
      }
      if (queued.claimedAt !== undefined && this.now() - queued.claimedAt <= DECISION_CLAIM_TTL_MS) {
        refused.push({ jid, reason: 'decision_in_flight' });
        continue;
      }
      accepted.push(jid);
    }
    return { accepted, refused };
  }
}
