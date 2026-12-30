/**
 * Draft review routes, moved out of api.ts (#270) with no behavior change: the pending draft list,
 * the read-only calibration and shadow-calibration surfaces (#297), and approving or rejecting a
 * draft, including held tool calls (#439) and trifecta MCP approvals (#581).
 */
import type { Hono } from 'hono';
import { executeApprovedHarnessTool } from '../agent/approved-tool-execution';
import { executeApprovedPlannerAction, PLANNER_DRAFT_SERVER } from '../agent/bounded-planner';
import { recordDraftDecision } from '../agent/team-coordinator/executive/owner-preferences';
import { withDraftHold } from '../domain/draft-hold-explanation';
import type { SendIntentService } from '../domain/send-intent-service';
import { grantTrifectaApproval, isTrifectaDraft } from '../mcp/trifecta-guard';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import type { ApiDependencies } from './api';

export type DraftRouteDeps = Pick<ApiDependencies,
  'memoryStore' | 'sse' | 'voiceSynthesizer' | 'capabilities' | 'mcpClientManager' | 'reflectionWorker' | 'ceoSettings'>;

export interface DraftRouteContext {
  /** The send-intent service, built on first use. */
  getDelivery: () => SendIntentService;
}

export function registerDraftRoutes(app: Hono, deps: DraftRouteDeps, context: DraftRouteContext): void {
  const { getDelivery } = context;
  const toolApprovalsInFlight = new Set<string>();

  // #946: each pending draft carries the guard that held it, so the owner panel can name the
  // reason for every holding path and not only the two that record a hold object.
  app.get('/api/drafts', (c) => {
    const drafts = deps.memoryStore.getPendingDrafts().map(withDraftHold);
    return c.json({ drafts });
  });

  // #297: read-only calibration surface over recorded draft outcomes — accuracy
  // by confidence bucket per intent, coverage, and the estimated error at a
  // threshold. Shadow mode only: nothing here changes the gate.
  app.get('/api/drafts/calibration', (c) => {
    const thresholdRaw = c.req.query('threshold');
    const threshold = thresholdRaw === undefined ? 0.75 : Number(thresholdRaw);
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      return c.json({ error: 'threshold must be a number between 0 and 1' }, 400);
    }
    const sinceRaw = c.req.query('since');
    const untilRaw = c.req.query('until');
    const since = sinceRaw === undefined ? undefined : Number(sinceRaw);
    const until = untilRaw === undefined ? undefined : Number(untilRaw);
    if ((since !== undefined && !Number.isFinite(since)) || (until !== undefined && !Number.isFinite(until))) {
      return c.json({ error: 'since and until must be epoch milliseconds' }, 400);
    }
    const intent = c.req.query('intent');
    if (intent !== undefined && intent.length > 64) {
      return c.json({ error: 'intent is too long' }, 400);
    }
    return c.json(deps.memoryStore.getDraftCalibration({ intent, since, until, threshold }));
  });

  // #297 slice 1c: shadow calibrator evaluation — would-be calibrated
  // thresholds from recorded outcomes, with projected coverage/error deltas
  // against the current threshold. Evidence only: the response carries
  // `applied: false` and nothing here can move the gate.
  app.get('/api/drafts/calibration/shadow', (c) => {
    const targetRaw = c.req.query('targetErrorRate');
    const targetErrorRate = targetRaw === undefined ? 0.05 : Number(targetRaw);
    if (!Number.isFinite(targetErrorRate) || targetErrorRate <= 0 || targetErrorRate > 0.5) {
      return c.json({ error: 'targetErrorRate must be a number above 0 and at most 0.5' }, 400);
    }
    const currentRaw = c.req.query('currentThreshold');
    const currentThreshold = currentRaw === undefined ? 0.75 : Number(currentRaw);
    if (!Number.isFinite(currentThreshold) || currentThreshold < 0 || currentThreshold > 1) {
      return c.json({ error: 'currentThreshold must be a number between 0 and 1' }, 400);
    }
    const sinceRaw = c.req.query('since');
    const untilRaw = c.req.query('until');
    const since = sinceRaw === undefined ? undefined : Number(sinceRaw);
    const until = untilRaw === undefined ? undefined : Number(untilRaw);
    if ((since !== undefined && !Number.isFinite(since)) || (until !== undefined && !Number.isFinite(until))) {
      return c.json({ error: 'since and until must be epoch milliseconds' }, 400);
    }
    const intent = c.req.query('intent');
    if (intent !== undefined && intent.length > 64) {
      return c.json({ error: 'intent is too long' }, 400);
    }
    return c.json(deps.memoryStore.getDraftShadowCalibration({ intent, since, until, targetErrorRate, currentThreshold }));
  });

  app.post('/api/drafts/:draftId/approve', async (c) => {
    const draftId = c.req.param('draftId');
    const body = await c.req.json().catch(() => ({}));
    const draft = deps.memoryStore.getDraft(draftId);
    if (!draft) return c.json({ error: 'Draft not found' }, 404);
    // #415: a held draft past its expiry can never be approved into a send.
    if (draft.status === 'expired' || (draft.status === 'pending' && draft.expiresAt !== undefined && draft.expiresAt <= Date.now())) {
      if (draft.status === 'pending') deps.memoryStore.updateDraftStatus(draftId, 'expired');
      deps.sse.broadcast('draft_updated', { draftId, status: 'expired' });
      logEvent('info', 'draft_approve_expired', { draft: draftId });
      return c.json({ error: 'Draft expired', code: 'draft_expired', draftId }, 410);
    }
    if (draft.status === 'pending' && draft.hold?.kind === 'reply_cap' &&
        !(typeof body.editedText === 'string' && body.editedText.trim())) {
      return c.json({ error: 'Write a reply before approving this handoff', code: 'reply_required' }, 400);
    }
    // #581: a trifecta approval draft grants one gated MCP call; approving it
    // sends nothing. The MCP client retries the exact call to execute it.
    if (draft.status === 'pending' && isTrifectaDraft(draft)) {
      if (!grantTrifectaApproval(deps.memoryStore, draftId)) {
        return c.json({ error: 'Draft already processed' }, 409);
      }
      deps.sse.broadcast('draft_updated', { draftId, status: 'approved' });
      logEvent('info', 'mcp_trifecta_approval_granted', { draft: draftId, tool: draft.toolCall?.toolName });
      return c.json({
        success: true,
        approvalGranted: true,
        draftId,
        tool: draft.toolCall?.toolName,
        message: 'MCP approval granted. The MCP client retries the exact call to execute it once.'
      });
    }
    let replyText = String(body.editedText || body.replyText || draft.proposedReply || '');
    const asVoice = deps.voiceSynthesizer?.available === true &&
      (body.asVoice !== undefined ? Boolean(body.asVoice) : Boolean(draft.sendAsVoiceNote));

    if (draft.toolCall && draft.status === 'pending') {
      // #200 review: the send ledger already makes a repeated approval idempotent, but the tool call
      // sits before it, so two approvals arriving together ran a side-effecting tool twice. One runtime
      // serves one data directory, so the approvals in flight for a draft are enough to run it once.
      if (toolApprovalsInFlight.has(draftId)) return c.json({ error: 'Draft approval is already running' }, 409);
      toolApprovalsInFlight.add(draftId);
      try {
        // #439: harness tool drafts execute through the tool registry in the owner
        // lane; only external MCP drafts go to the MCP client manager.
        if (draft.toolCall.serverName === PLANNER_DRAFT_SERVER) {
          if (!deps.capabilities?.planner) return c.json({ error: 'Planner is not configured to execute the held action' }, 503);
          try {
            const executed = await executeApprovedPlannerAction(deps.capabilities.planner, draft);
            if (!replyText.trim()) replyText = executed.followUpText;
          } catch (err) {
            return c.json({ error: err instanceof Error ? err.message : 'Held planner action failed' }, 502);
          }
        } else if (draft.toolCall.serverName === 'harness') {
          if (!deps.capabilities?.registry) {
            return c.json({ error: 'Harness tool registry is not configured to execute tool draft' }, 503);
          }
          const harnessResult = await executeApprovedHarnessTool(deps.capabilities.registry, draft.toolCall, draftId);
          if (!harnessResult.ok) {
            return c.json({ error: harnessResult.error || 'Harness tool execution failed' }, 502);
          }
        } else {
          if (!deps.mcpClientManager) {
            return c.json({ error: 'External MCP client manager is not configured to execute tool draft' }, 503);
          }
          const toolResult = await deps.mcpClientManager.callTool(draft.toolCall.namespacedName, draft.toolCall.args, { approvalSatisfied: true });
          // An approved forced call uses up its `once` override, as an autopilot call would.
          if (toolResult.dispatched !== false) deps.mcpClientManager.consumeOnceToolOverrides(draft.chatId, [draft.toolCall.namespacedName]);
          if (!toolResult.ok) {
            return c.json({ error: toolResult.error || 'External MCP tool execution failed', toolResult }, 502);
          }
        }
        if (!replyText.trim()) {
          replyText = draft.toolCall.proposedFollowUp?.trim() || `Done — executed ${draft.toolCall.toolName}.`;
        }
      } finally {
        toolApprovalsInFlight.delete(draftId);
      }
    }

    try {
      const approved = await getDelivery().approveDraft(draftId, replyText, 1, asVoice);
      if (approved.teamGoverned) {
        return c.json({ error: 'This chat follows a project task; its messages are approved on the team proposals list', code: 'TEAM_GOVERNED_CHAT', draftId }, 409);
      }
      // #495: the answered message was edited or deleted after this draft
      // was written; approval fails closed and the draft is expired.
      if (approved.fenced) {
        deps.sse.broadcast('draft_updated', { draftId, status: 'expired' });
        logEvent('info', 'draft_approve_fenced', { draft: draftId, reason: approved.fenced });
        return c.json({
          error: approved.fenced === 'answered_message_deleted'
            ? 'The message this draft answers was deleted'
            : 'The message this draft answers was edited; review the corrected text',
          code: approved.fenced, draftId,
        }, 410);
      }
      if (!approved.result) return c.json({ error: 'Draft already processed' }, 409);
      if (approved.created) {
        // #308: an executive draft teaches the executive assistant, a customer draft the reply learning.
        // The message has gone out; a learning failure is logged and never fails the approval.
        try {
          recordDraftDecision({
            draft, outcome: 'approved', revisedReply: replyText,
            reflectionWorker: deps.reflectionWorker, preferences: deps.ceoSettings?.preferences,
          });
        } catch (err: unknown) {
          logEvent('warn', 'draft_learning_failed', { error: describeErrorDetail(err) });
        }
      }
      deps.sse.broadcast('draft_updated', {
        draftId,
        status: approved.result.intent.state === 'accepted' ? 'sent' : 'approved'
      });
      const success = ['accepted', 'delivered', 'read'].includes(approved.result.intent.state);
      const payload = {
        success,
        alreadyProcessed: !approved.created,
        intentId: approved.result.intent.id,
        state: approved.result.intent.state,
        message: approved.result.message,
        needsReconciliation: approved.result.intent.state === 'uncertain'
      };
      return success ? c.json(payload) : c.json(payload, 202);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      const name = error instanceof Error ? error.name : '';
      return c.json({ error: msg }, name === 'SendIntentConflictError' ? 409 : 500);
    }
  });

  app.post('/api/drafts/:draftId/reject', (c) => {
    const draftId = c.req.param('draftId');
    const draft = deps.memoryStore.getDraft(draftId);
    // #415: rejecting an expired draft is an idempotent no-op; expiry stays terminal.
    if (draft?.status === 'expired') {
      deps.sse.broadcast('draft_updated', { draftId, status: 'expired' });
      return c.json({ success: true, draftId, status: 'expired', alreadyProcessed: true });
    }
    // A draft already approved or sent went out (or is going out); rejecting it would rewrite that.
    if (draft?.status === 'approved' || draft?.status === 'sent') {
      return c.json({ error: 'draft_already_sent', draftId, status: draft.status }, 409);
    }
    deps.memoryStore.updateDraftStatus(draftId, 'rejected');
    deps.sse.broadcast('draft_updated', { draftId, status: 'rejected' });

    if (draft) {
      recordDraftDecision({ draft, outcome: 'rejected', reflectionWorker: deps.reflectionWorker, preferences: deps.ceoSettings?.preferences });
    }

    return c.json({ success: true, draftId });
  });
}
