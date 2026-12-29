import type { MetaBilledAnalyticsResponse } from './types';
import {
  array,
  boolean,
  fields,
  nullable,
  number,
  numberRecord,
  oneOf,
  optional,
  optionalNumber,
  optionalString,
  record,
  string,
  strings,
} from './response-contract-primitives';
import {
  agentDecision,
  agentDraft,
  chatMessage,
  chatSummary,
  circuitBreaker,
  connectedUser,
  connectionState,
  contactMemory,
  conversationNote,
  contactPayload,
  contextBudget,
  conversationFold,
  dossier,
  foldJob,
  funnelMethod,
  funnelMode,
  funnelTargetResult,
  messageSearchHit,
  persona,
  policy,
  systemStatus,
} from './response-contract-chat-shapes';
import {
  brandEvidence,
  brandSource,
  broadcastCampaign,
  broadcastRecipient,
  calibrationBucket,
  calibrationIntent,
  calibrationThresholdError,
  compactionProposal,
  eligibleBroadcastContact,
  falseLiteral,
  fastDecisionCard,
  liveShareStart,
  liveShareStatus,
  liveShareStop,
  liveShareUpdate,
  metaTemplateSummary,
  metaTemplateSync,
  pollResults,
  promptVersionSummary,
  sendInteractive,
  sendLocationContact,
  sendPoll,
  sendShareable,
  shadowScope,
  statusPost,
  statusPostView,
} from './response-contract-ops-shapes';
export { systemStatus } from './response-contract-chat-shapes';
export {
  array,
  boolean,
  fields,
  number,
  optional,
  record,
  string,
} from './response-contract-primitives';
export type { ResponseContract } from './response-contract-primitives';

const isMetaUnavailable = (s: Record<string, unknown>) =>
  s.state === 'unavailable' && typeof s.summary === 'string';
const isMetaPricingOk = (s: Record<string, unknown>) =>
  s.state === 'ok' && typeof s.totalCost === 'number' && typeof s.totalVolume === 'number'
  && Array.isArray(s.byCategory) && Array.isArray(s.byCountry);
const isMetaTemplateOk = (s: Record<string, unknown>) =>
  s.state === 'ok' && typeof s.totalCost === 'number' && Array.isArray(s.items)
  && typeof s.clamped === 'boolean' && typeof s.lookbackDays === 'number';
const isMetaMessagingOk = (s: Record<string, unknown>) =>
  s.state === 'ok' && typeof s.sent === 'number' && typeof s.delivered === 'number';

function isMetaBilledAnalyticsResponse(value: unknown): value is MetaBilledAnalyticsResponse {
  if (!record(value)) return false;
  if (value.available === false) {
    return typeof value.reason === 'string' && typeof value.summary === 'string';
  }
  if (value.available !== true) return false;
  return record(value.range) && typeof value.range.startSec === 'number' && typeof value.range.endSec === 'number'
    && record(value.granularity) && typeof value.granularity.pricing === 'string' && typeof value.granularity.adjusted === 'boolean'
    && record(value.currency) && typeof value.currency.code === 'string' && typeof value.currency.fallback === 'boolean'
    && record(value.pricing) && (isMetaPricingOk(value.pricing) || isMetaUnavailable(value.pricing))
    && record(value.templates) && (isMetaTemplateOk(value.templates) || (isMetaUnavailable(value.templates) && typeof value.templates.clamped === 'boolean'))
    && record(value.messaging) && (isMetaMessagingOk(value.messaging) || isMetaUnavailable(value.messaging));
}

export const responseContracts = {
  promptVersions: fields({
    scopeId: string,
    layer: oneOf('platform', 'tenant', 'campaign'),
    pointedVersionId: nullable(string),
    versions: array(promptVersionSummary),
  }),
  promptVersionDetail: fields({ version: fields({
    id: string, layer: oneOf('platform', 'tenant', 'campaign'), version: number,
    contentHash: string, createdAt: number, publishedAt: optionalNumber,
    baseVersionId: optionalString, pointed: boolean, content: string,
  }) }),
  promptDiff: fields({ from: string, to: string, layer: oneOf('platform', 'tenant', 'campaign'), added: strings, removed: strings }),
  promptTest: fields({
    versionId: string,
    outcome: oneOf('pass', 'regression', 'inconclusive'),
    failingCaseIds: optional(strings),
    detail: optionalString,
  }),
  promptPublish: fields({ published: boolean, version: nullable(promptVersionSummary) }),
  promptRollback: fields({ rolledBack: boolean, version: promptVersionSummary }),
  draftCalibration: fields({
    generatedAt: number, brandId: string, since: number, until: number,
    threshold: number, minSample: number,
    totals: fields({
      decisions: number, drafted: number, autoSent: number, decided: number,
      pending: number, superseded: number, acceptedAsIs: number,
      acceptedEdited: number, rejected: number, expired: number,
      toolDrafts: number, deterministic: number,
      customerOutcomesRecorded: number, customerReplied: number,
    }),
    coverage: nullable(number), acceptanceRate: nullable(number),
    estimatedErrorAtThreshold: calibrationThresholdError,
    buckets: array(calibrationBucket),
    intents: array(calibrationIntent),
  }),
  shadowCalibration: fields({
    generatedAt: number, brandId: string, since: number, until: number,
    mode: oneOf('shadow'), applied: falseLiteral,
    targetErrorRate: number, currentThreshold: number, minSample: number,
    global: shadowScope,
    intents: array(shadowScope),
    candidateIntents: number,
  }),
  fastDecisions: fields({ tasks: array(fastDecisionCard) }),
  fastDecisionState: fields({ task: fastDecisionCard }),
  brandSources: fields({sources:array(brandSource)}),
  brandTools: fields({tools:array(fields({name:string,kind:oneOf('read','write'),scope:string}))}),
  brandConflicts: fields({conflicts:array(fields({field:oneOf('returns_days'),values:array(number),sourceIds:strings,versionIds:strings}))}),
  brandSaved: fields({sourceId:string,versionId:string,changed:boolean}),
  brandRetired: fields({sourceId:string,retired:boolean}),
  brandConnected: fields({connected:boolean,brandId:string,tool:string}),
  brandRetrieval: fields({evidence:array(brandEvidence),answerability:oneOf('supported','insufficient'),semanticEnabled:boolean,lexicalIndex:oneOf('fts5')}),
  brandResolution: fields({status:oneOf('answered','clarification','waiting_provider'),reply:string,workflowId:string,evidence:array(fields({kind:oneOf('brand','provider','web'),source:string,versionId:optionalString,observedAt:optionalNumber}))}),
  dashboardStatus: fields({ required: boolean, authenticated: boolean }),
  learningCompaction: fields({ pendingCompaction: nullable(compactionProposal) }),
  flywheelOverview: fields({
    settings: fields({
      enabled: boolean, samplingRate: number, maxJudgeCallsPerRun: number, maxJudgeCallsPerDay: number,
      dimensions: strings,
    }),
    verdictCounts: fields({
      total: number,
      byDimension: array(fields({ dimension: string, yes: number, no: number, unknown: number })),
    }),
    gaps: array(fields({
      kind: string, count: number, rate: optionalNumber, detail: string, suggestedAction: string, sourceComplete: boolean,
    })),
    proposals: array(fields({
      id: string, failureClass: string, scope: oneOf('brand', 'agent'), targetSurface: string,
      targetRef: optionalString, bullet: string, expectedEffect: string, risk: string,
      evidenceTurnIds: strings, state: oneOf('proposed', 'reviewed', 'rejected', 'applied'), createdAt: number,
    })),
    lessons: array(fields({
      id: string, proposalId: string, failureClass: string, scope: oneOf('brand', 'agent'), targetSurface: string,
      mechanism: oneOf('prompt_version', 'workbook_rule', 'knowledge_entry', 'router_preference'), bullet: string,
      state: oneOf('active', 'reverted', 'superseded'), appliedBy: string, appliedAt: number, reviewBy: number,
      promptVersionId: optionalString,
      baseline: fields({ judged: number, failures: number }),
      gate: fields({
        outcome: oneOf('pass', 'regression', 'inconclusive'), failingCaseIds: strings, detail: string, overridden: boolean,
      }),
      regressionSuspectedAt: optionalNumber, reviewDueAt: optionalNumber,
    })),
    audit: array(fields({
      id: string, proposalId: string, lessonId: optionalString, action: string, actor: string, detail: string, at: number,
    })),
    applyEnabled: boolean,
    applyDisabledReason: string,
    routeQuality: array(fields({
      tier: string, selectedModel: string, turns: number, judged: number, failures: number,
      failureRate: optionalNumber, avgTurnLatencyMs: number, avgCostMicroUsd: optionalNumber,
    })),
    routerStats: fields({ matched: number, noMatch: number, failed: number }),
    handoffStats: fields({
      handoffs: number, resolved: number, open: number,
      byOutcome: numberRecord, byReason: numberRecord,
    }),
    recentHandoffs: array(fields({
      id: string, chatId: string, kind: string, reason: optionalString,
      outcome: optionalString, inboundMessageId: optionalString, at: number,
    })),
    stageStats: fields({ transitions: number, byToStage: numberRecord }),
  }),
  flywheelTrace: fields({
    trace: fields({
      completeness: oneOf('recorded', 'reconstructed'),
      chatId: string,
      inboundMessageId: optionalString,
      replyMessageId: optionalString,
      replyTimestamp: number,
      consultState: optionalString,
      consultHits: optionalNumber,
      knowledgeSourceIds: strings,
      factRefs: array(fields({ key: string, valueHash: string })),
      lessonIds: strings,
      promptVersionId: optionalString,
      replyHash: optionalString,
      route: optional(fields({
        tier: string, selectedModel: string, source: string, confidence: number,
        outcome: string, preferenceApplied: boolean,
      })),
      stageAtReply: optionalString,
      handoff: optional(fields({ reason: string, outcome: optionalString })),
      missingSources: strings,
    }),
  }),
  flywheelReview: fields({
    proposal: fields({
      id: string, failureClass: string, scope: oneOf('brand', 'agent'), targetSurface: string,
      targetRef: optionalString, bullet: string, expectedEffect: string, risk: string,
      evidenceTurnIds: strings, state: oneOf('proposed', 'reviewed', 'rejected', 'applied'), createdAt: number,
    }),
  }),
  flywheelApply: fields({
    outcome: oneOf('applied', 'manual'),
    lesson: optional(fields({
      id: string, proposalId: string, failureClass: string, scope: oneOf('brand', 'agent'), targetSurface: string,
      mechanism: oneOf('prompt_version', 'workbook_rule', 'knowledge_entry', 'router_preference'), bullet: string,
      state: oneOf('active', 'reverted', 'superseded'), appliedBy: string, appliedAt: number, reviewBy: number,
      promptVersionId: optionalString,
      baseline: fields({ judged: number, failures: number }),
      gate: fields({
        outcome: oneOf('pass', 'regression', 'inconclusive'), failingCaseIds: strings, detail: string, overridden: boolean,
      }),
      regressionSuspectedAt: optionalNumber, reviewDueAt: optionalNumber,
    })),
    proposal: fields({
      id: string, failureClass: string, scope: oneOf('brand', 'agent'), targetSurface: string,
      targetRef: optionalString, bullet: string, expectedEffect: string, risk: string,
      evidenceTurnIds: strings, state: oneOf('proposed', 'reviewed', 'rejected', 'applied'), createdAt: number,
    }),
    detail: optionalString,
  }),
  flywheelGateBlocked: fields({
    error: string,
    gate: fields({
      outcome: oneOf('pass', 'regression', 'inconclusive'), failingCaseIds: strings, detail: string,
    }),
    proposal: fields({
      id: string, failureClass: string, scope: oneOf('brand', 'agent'), targetSurface: string,
      targetRef: optionalString, bullet: string, expectedEffect: string, risk: string,
      evidenceTurnIds: strings, state: oneOf('proposed', 'reviewed', 'rejected', 'applied'), createdAt: number,
    }),
  }),
  flywheelConflict: fields({
    error: string,
    detail: string,
    conflicts: array(fields({
      lessonId: optionalString, source: string, text: string, kind: string,
    })),
  }),
  flywheelRevert: fields({
    lesson: fields({
      id: string, proposalId: string, failureClass: string, scope: oneOf('brand', 'agent'), targetSurface: string,
      mechanism: oneOf('prompt_version', 'workbook_rule', 'knowledge_entry', 'router_preference'), bullet: string,
      state: oneOf('active', 'reverted', 'superseded'), appliedBy: string, appliedAt: number, reviewBy: number,
      promptVersionId: optionalString,
      baseline: fields({ judged: number, failures: number }),
      gate: fields({
        outcome: oneOf('pass', 'regression', 'inconclusive'), failingCaseIds: strings, detail: string, overridden: boolean,
      }),
      regressionSuspectedAt: optionalNumber, reviewDueAt: optionalNumber,
    }),
  }),
  compactionResolution: fields({ status: oneOf('applied', 'rejected', 'stale', 'blocked', 'not_found') }),
  systemStatus,
  dossier: fields({ dossier }),
  updatedDossier: fields({ success: boolean, dossier }),
  status: fields({ status: string }),
  capabilities: fields({ capabilities: array(fields({ capability: string, enabled: boolean, reason: string })) }),
  chats: fields({
    chats: array(chatSummary),
    nextCursor: optionalString,
    hasMore: optional(boolean),
    sortBy: optional(oneOf('last_active', 'name', 'unread')),
  }),
  groupMetadata: fields({
    group: fields({
      groupId: string, subject: string, description: optionalString, ownerJid: optionalString,
      announce: boolean, restrict: boolean, memberAddMode: boolean, joinApprovalMode: boolean,
      ephemeralDuration: optionalNumber, participantCount: number,
      participants: array(fields({ jid: string, role: oneOf('superadmin', 'admin', 'member') })),
      selfRole: oneOf('superadmin', 'admin', 'member', 'not_participant'),
      inviteGeneration: number, inviteUpdatedAt: optionalNumber, fetchedAt: number, updatedAt: number,
    }),
    refreshed: boolean, changedFields: strings,
  }),
  // #501 slice 2: mutation responses share the group shape; destructive calls
  // may instead carry a confirmation token (all fields optional covers both).
  groupMutation: fields({
    group: optional(fields({
      groupId: string, subject: string, description: optionalString, ownerJid: optionalString,
      announce: boolean, restrict: boolean, memberAddMode: boolean, joinApprovalMode: boolean,
      ephemeralDuration: optionalNumber, participantCount: number,
      participants: array(fields({ jid: string, role: oneOf('superadmin', 'admin', 'member') })),
      selfRole: oneOf('superadmin', 'admin', 'member', 'not_participant'),
      inviteGeneration: number, inviteUpdatedAt: optionalNumber, fetchedAt: number, updatedAt: number,
    })),
    refreshed: optional(boolean), changedFields: optional(strings),
    results: optional(array(fields({
      jid: string, outcome: oneOf('ok', 'failed', 'refused'), reason: optionalString, status: optionalString,
    }))),
    added: optional(strings),
    refused: optional(array(fields({ jid: string, reason: string }))),
    left: optional(boolean),
    confirmationRequired: optional(boolean),
    confirmationToken: optionalString,
    expiresAt: optionalNumber,
    summary: optional(fields({
      action: string, groupId: string, targets: strings, destructiveReasons: strings,
    })),
  }),
  groupAudit: fields({
    audit: array(fields({
      id: number, groupId: string, action: string, outcome: string,
      targets: strings, detail: string, createdAt: number,
    })),
  }),
  // #501 slice 3: the join-request queue and its decision outcomes.
  groupJoinRequests: fields({
    requests: array(fields({
      groupId: string, jid: string, participantLid: optionalString,
      method: optional(oneOf('invite_link', 'linked_group_join', 'non_admin_add')),
      status: oneOf('pending', 'approved', 'rejected', 'revoked', 'resolved_external'),
      source: oneOf('poll', 'event'), generation: number,
      requestedAt: number, firstSeenAt: number, lastSeenAt: number,
      decidedAt: optionalNumber,
      decisionAction: optional(oneOf('approve', 'reject')), decidedBy: optional(oneOf('owner', 'policy')),
      lastError: optionalString,
      claimAction: optional(oneOf('approve', 'reject')), claimedAt: optionalNumber,
    })),
    pendingCount: number, refreshed: boolean, newCount: number, resolvedCount: number,
    autoApproved: number, autoRejected: number,
  }),
  // #501 slice 4: the join-request auto-policy and its save outcome.
  groupJoinPolicy: fields({
    policy: fields({
      groupId: string, enabled: boolean,
      autoApprove: oneOf('none', 'allowlist', 'all'),
      autoRejectDenylist: boolean,
      allowlist: strings, denylist: strings,
      approveMethods: array(oneOf('invite_link', 'linked_group_join', 'non_admin_add')),
      maxAutoDecisionsPerHour: number, autoApproveDelayMs: number,
      revision: number, updatedAt: number, updatedBy: optionalString,
    }),
  }),
  groupJoinPolicyUpdate: fields({
    policy: fields({
      groupId: string, enabled: boolean,
      autoApprove: oneOf('none', 'allowlist', 'all'),
      autoRejectDenylist: boolean,
      allowlist: strings, denylist: strings,
      approveMethods: array(oneOf('invite_link', 'linked_group_join', 'non_admin_add')),
      maxAutoDecisionsPerHour: number, autoApproveDelayMs: number,
      revision: number, updatedAt: number, updatedBy: optionalString,
    }),
    changedFields: strings, autoApproved: number, autoRejected: number, pendingCount: number,
  }),
  groupJoinDecision: fields({
    results: array(fields({
      jid: string, outcome: oneOf('ok', 'failed', 'refused'), reason: optionalString, status: optionalString,
    })),
    requests: array(fields({
      groupId: string, jid: string, participantLid: optionalString,
      method: optional(oneOf('invite_link', 'linked_group_join', 'non_admin_add')),
      status: oneOf('pending', 'approved', 'rejected', 'revoked', 'resolved_external'),
      source: oneOf('poll', 'event'), generation: number,
      requestedAt: number, firstSeenAt: number, lastSeenAt: number,
      decidedAt: optionalNumber,
      decisionAction: optional(oneOf('approve', 'reject')), decidedBy: optional(oneOf('owner', 'policy')),
      lastError: optionalString,
      claimAction: optional(oneOf('approve', 'reject')), claimedAt: optionalNumber,
    })),
    pendingCount: number,
  }),
  outboundHealth: fields({
    outbound: fields({
      accountKey: string, enabled: boolean, metaTierManagedExternally: boolean, paused: boolean,
      pauseReason: optional(oneOf('manual', 'opt_out_spike', 'disconnect_spike', 'restriction', 'low_reply_rate')),
      pausedAt: optionalNumber, accountAgeDays: number, warmupDay: number, warmupFraction: number,
      effectivePerMinute: number, effectivePerHour: number, effectivePerDay: number,
      usedMinute: number, usedHour: number, usedDay: number, repliesDay: number,
      remainingMinute: number, remainingHour: number, remainingDay: number,
      lastRefusal: optional(fields({
        reason: string, window: optional(oneOf('minute', 'hour', 'day')), at: number,
      })),
      heldCount: number,
      metaTier: optional(fields({
        state: oneOf('reported', 'not_reported', 'unavailable'),
        limitPerDay: nullable(number), unlimited: boolean, initiatedChatsDay: number,
        remainingDay: nullable(number), nearLimit: boolean,
      })),
      campaignReplyRates: optional(array(fields({
        campaignId: string, name: string, initiatedChats: number, repliedChats: number,
      }))),
    }),
  }),
  // #948: the operating limits in force, with what is left of each.
  operatingLimits: fields({
    asOf: number,
    sends: nullable(fields({
      perMinute: number, usedMinute: number, remainingMinute: number,
      perHour: number, usedHour: number, remainingHour: number,
      perDay: number, usedDay: number, remainingDay: number,
      paused: boolean, pauseReason: optionalString, heldCount: number,
    })),
    autopilotReplyCap: fields({
      cap: nullable(number),
      chatsAtCap: array(fields({
        chatId: string, used: nullable(number), cap: number, expiresAt: optionalNumber,
      })),
    }),
    budgets: array(fields({
      scopeType: string, scopeId: string, windowKind: string,
      limitMicroUsd: number, spentMicroUsd: number, remainingMicroUsd: nullable(number),
      status: string, resetsAt: number,
    })),
  }),
  // #961: group anti-forward owner-review flags (metadata only).
  groupAntiForwardFlags: fields({
    flags: array(fields({
      id: string, chatId: string, messageId: string, sender: string,
      mode: oneOf('flag', 'sales-guard'),
      reason: oneOf('forwarded_newsletter', 'sales_signals'),
      signals: array(oneOf('price', 'cta', 'urgency', 'contact')),
      newsletterJid: optionalString, newsletterName: optionalString,
      serverMessageId: optionalNumber,
      status: oneOf('open', 'resolved'),
      resolution: optional(oneOf('dismissed', 'exempted_sender', 'exempted_channel')),
      resolvedBy: optionalString, resolvedAt: optionalNumber,
      createdAt: number,
    })),
    openCount: number,
  }),
  groupAntiForwardFlagResolved: fields({
    flag: fields({
      id: string, chatId: string, messageId: string, sender: string,
      mode: oneOf('flag', 'sales-guard'),
      reason: oneOf('forwarded_newsletter', 'sales_signals'),
      signals: array(oneOf('price', 'cta', 'urgency', 'contact')),
      newsletterJid: optionalString, newsletterName: optionalString,
      serverMessageId: optionalNumber,
      status: oneOf('open', 'resolved'),
      resolution: optional(oneOf('dismissed', 'exempted_sender', 'exempted_channel')),
      resolvedBy: optionalString, resolvedAt: optionalNumber,
      createdAt: number,
    }),
  }),
  calls: fields({
    calls: array(fields({
      callId: string, chatId: string, callerJid: string, direction: oneOf('inbound'),
      isVideo: boolean, isGroup: boolean,
      status: oneOf('offered', 'accepted', 'rejected', 'timeout', 'terminated'),
      offeredAt: number, updatedAt: number, acceptedAt: optionalNumber, endedAt: optionalNumber,
      rejectOutcome: oneOf('not_attempted', 'rejected_by_agent', 'rejected_by_owner_device', 'failed'),
      rejectError: optionalString,
      fallbackOutcome: oneOf('pending', 'sent', 'suppressed', 'failed'),
      fallbackReason: optionalString, fallbackIntentId: optionalString, fallbackAt: optionalNumber,
    })),
    total: number, limit: number, offset: number,
  }),
  verificationStats: fields({
    supported: boolean, enabled: boolean,
    liveChecks: number, liveBatches: number, cacheHits: number, cacheMisses: number,
    unknowns: number, probeFailures: number, circuitOpen: boolean,
    store: fields({
      total: number, onWhatsapp: number, notOnWhatsapp: number,
      fresh: number, stale: number, withLid: number,
    }),
    recent: array(fields({
      chatId: string, phoneDigits: string,
      status: oneOf('on_whatsapp', 'not_on_whatsapp'), source: string,
      lidJid: optionalString, checkedAt: number, expiresAt: number,
    })),
  }),
  verificationRecheck: fields({
    supported: boolean,
    decision: fields({
      chatId: string, phoneDigits: optionalString,
      status: oneOf('on_whatsapp', 'not_on_whatsapp', 'unknown'), source: string,
      lidJid: optionalString, checkedAt: optionalNumber, expiresAt: optionalNumber,
      previousStatus: optionalString,
    }),
  }),
  conversationLifecycle: fields({
    chat: chatSummary,
    events: array(fields({
      id: string, chatId: string,
      kind: oneOf('status_changed', 'reopened', 'assigned', 'unassigned', 'first_inbound', 'first_response', 'first_human_response'),
      fromStatus: optional(oneOf('open', 'pending', 'resolved')), toStatus: optional(oneOf('open', 'pending', 'resolved')),
      assignee: optionalString, actor: oneOf('owner', 'system', 'inbound', 'agent', 'helpdesk'), createdAt: number,
    })),
  }),
  chatMessages: fields({ messages: array(chatMessage) }),
  messageSearch: fields({
    hits: array(messageSearchHit),
    nextCursor: nullable(string),
    hasMore: boolean,
    limit: number,
    queryTokens: array(string),
    index: oneOf('fts5'),
  }),
  messageContext: fields({
    anchor: messageSearchHit,
    messages: array(messageSearchHit),
    hasMoreBefore: boolean,
    hasMoreAfter: boolean,
  }),
  // #579: lazy media load — a scoped, expiring download reference for the bytes.
  mediaLoad: fields({
    status: string,
    download: fields({ path: string, expiresAt: number }),
  }),
  sendInteractive,
  sendPoll,
  pollResults: fields({ poll: pollResults }),
  polls: fields({ polls: array(pollResults) }),
  closePoll: fields({ poll: pollResults, alreadyClosed: boolean }),
  sendLocationContact,
  liveShareStart,
  liveShareUpdate,
  liveShareStop,
  liveShareStatus,
  sendShareable,
  shareAudit: fields({
    sends: array(fields({
      intentId: string, kind: oneOf('location', 'contact'), sourceId: string,
      chatId: string, state: string, createdAt: number,
    })),
  }),
  shareCardMaterialized: fields({
    card: contactPayload, sourceContactId: string,
    sharedFields: array(oneOf('name', 'phone', 'organization', 'title', 'email', 'url', 'address')),
  }),
  sendMessage: fields({ success: boolean, message: optional(chatMessage), state: string, intentId: string }),
  sendIntent: fields({ success: boolean, state: string, intentId: string }),
  success: fields({ success: boolean }),
  drafts: fields({ drafts: array(agentDraft) }),
  persona: fields({ persona, policy }),
  personaUpdate: fields({ success: boolean, persona, policy }),
  simulation: fields({
    success: boolean, simulatedMessage: chatMessage, decision: optional(agentDecision),
    draftCreated: optional(agentDraft), shouldSendImmediately: boolean,
  }),
  funnelMethods: fields({ methods: array(funnelMethod) }),
  funnelStats: fields({ circuitBreakers: array(circuitBreaker), activeMethodsCount: number }),
  funnelDispatch: fields({
    traceId: string, method: string, mode: funnelMode, startedAt: string, totalDurationMs: number,
    success: boolean, successfulCount: number, failedCount: number,
    error: optionalString, results: array(funnelTargetResult), winningTargetId: optionalString,
  }),
  circuitBreakerReset: fields({ success: boolean, targetId: string }),
  contactMemories: fields({ memories: array(contactMemory) }),
  conversationNotes: fields({
    chatId: string,
    notes: array(conversationNote),
    currentActorId: string,
    nextCursor: optional(nullable(string)),
  }),
  conversationNote: fields({ note: conversationNote }),
  conversationNoteDeleted: fields({ deleted: boolean, id: string }),
  savedMemory: fields({ status: string, message: optionalString, memories: optional(array(contactMemory)) }),
  style: fields({ style: string }),
  updatedStyle: fields({ success: boolean, style: string }),
  sticker: fields({
    success: optional(boolean), bytes: optionalNumber, stickerBase64: optionalString,
    error: optionalString, mimeType: optionalString,
  }),
  chatMutation: fields({ success: boolean, chatId: string }),
  workspaceStats: fields({
    chatsCount: number, messagesCount: number, draftsCount: number, memoriesCount: number,
    foldsCount: number, dbSizeBytes: number, connectionState: nullable(connectionState),
    connectedUser: optional(nullable(connectedUser)), transportMode: string,
  }),
  workspaceClean: fields({ success: boolean, freedBytes: number, cleanedItems: strings }),
  workspaceReset: fields({ success: boolean, target: string }),
  contextStatus: fields({ chatId: string, status: nullable(contextBudget) }),
  ruleWindows: fields({
    windows: array(fields({
      ruleId: string, action: string, turnsRemaining: number, continuousTurns: number, lastFiredAt: number,
    })),
  }),
  folds: fields({ chatId: string, folds: array(conversationFold) }),
  foldCompression: fields({ chatId: string, status: oneOf('scheduled'), jobId: string }),
  foldJob,
  memorySearch: fields({
    chatId: string, query: string, results: fields({ messages: array(chatMessage), folds: array(conversationFold) }),
  }),
  decompressedFold: fields({ foldId: string, chatId: string, total: number, messages: array(chatMessage) }),
  broadcasts: fields({ campaigns: array(broadcastCampaign) }),
  metaTemplates: fields({ templates: array(metaTemplateSummary), sync: metaTemplateSync }),
  metaTemplateSyncResult: fields({ synced: number, complete: boolean, pages: number, templates: array(metaTemplateSummary), sync: metaTemplateSync }),
  broadcastAudience: fields({ contacts: array(eligibleBroadcastContact), excludedNoInbound: optionalNumber }),
  broadcastDetails: fields({ campaign: broadcastCampaign, recipients: array(broadcastRecipient) }),
  broadcastRecipient: fields({ recipient: broadcastRecipient }),
  broadcastCampaign: fields({ campaign: broadcastCampaign }),
  statusPosts: fields({ posts: array(statusPost) }),
  statusPost: fields({ post: statusPost }),
  statusPostDetails: fields({ post: statusPost, views: array(statusPostView) }),
  statusAudience: fields({ count: number, contacts: array(eligibleBroadcastContact) }),
  metaBilledAnalytics: isMetaBilledAnalyticsResponse,
};
