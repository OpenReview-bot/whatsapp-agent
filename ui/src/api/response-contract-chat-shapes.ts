import type { InteractivePayload, MessageSearchHit } from './types';
import { isNativeChoiceReceipt } from '../../../src/domain/interactive-message';
import { isPollPayload, isPollSnapshot } from '../../../src/domain/poll-message';
import {
  type ContractOutput,
  type ResponseContract,
  array,
  boolean,
  fields,
  nullable,
  number,
  oneOf,
  optional,
  optionalNumber,
  optionalString,
  record,
  string,
  strings,
  trueLiteral,
  unknownElement,
} from './response-contract-primitives';

/** Status, chat, agent and context shapes used by the API response contracts. */

export const connectedUser = fields({ id: string, name: optionalString, phone: optionalString });
export const connectionState = oneOf('disconnected', 'connecting', 'qr_ready', 'pairing_code_ready', 'connected', 'failed');

// #413: Meta phone quality + messaging tier with explicit freshness, or the
// classified reason it is unavailable. Stale/pending/unavailable are named
// states; the last quality/tier transition rides along for the operator.
export const metaPhoneHealth = fields({
  qualityRating: optional(oneOf('GREEN', 'YELLOW', 'RED', 'UNKNOWN')),
  messagingLimit: optional(nullable(fields({
    kind: oneOf('tier', 'unlimited'),
    perDay: optionalNumber,
  }))),
  messagingLimitState: optional(oneOf('reported', 'not_reported', 'unavailable')),
  messagingLimitUnavailable: optional(fields({
    classification: string,
    summary: string,
    nextAction: string,
    code: optionalNumber,
    fbtraceId: optionalString,
  })),
  displayPhoneNumber: optionalString,
  state: optional(oneOf('fresh', 'stale', 'unavailable', 'pending')),
  stale: optional(boolean),
  fetchedAtMs: optionalNumber,
  lastTransition: optional(fields({
    atMs: number,
    kinds: array(string),
    severity: string,
    summary: string,
  })),
  lastKnown: optional(fields({
    qualityRating: oneOf('GREEN', 'YELLOW', 'RED', 'UNKNOWN'),
    messagingLimit: nullable(fields({
      kind: oneOf('tier', 'unlimited'),
      perDay: optionalNumber,
    })),
  })),
  unavailable: optional(boolean),
  classification: optionalString,
  nextAction: optionalString,
  code: optionalNumber,
  subcode: optionalNumber,
  details: optionalString,
  summary: optionalString,
  fbtraceId: optionalString,
});

// #451: silent-dead session facts from the mute watchdog.
export const transportHealth = fields({
  mute: boolean,
  capability: oneOf('ack', 'webhook-silence', 'none'),
  episodeAgeMs: number,
  unackedCount: number,
  transportFailureCount: number,
  lastConfirmationAt: nullable(number),
  stuckConnecting: boolean,
  recycleAttemptsInWindow: number,
  alertActive: boolean,
  // #494: egress proxy facts (endpoint never carries credentials).
  egressProxy: optional(fields({
    configured: boolean,
    state: oneOf('none', 'invalid', 'unknown', 'reachable', 'unreachable'),
    scheme: optionalString,
    endpoint: optionalString,
    lastError: optionalString,
    lastCheckedAt: optionalNumber,
  })),
});

// #453: CRM webhook operator alert counts on the status payload.
export const webhookAlerts = fields({
  active: number,
  acknowledged: number,
  oldestActiveAgeMs: optionalNumber,
});

// #258: active LLM provider facts; supportedModels drives the Settings model picker.
export const llmProvider = fields({
  id: string,
  capabilities: fields({
    toolCalling: boolean,
    jsonSchema: boolean,
    multimodal: boolean,
    groundedSearch: boolean,
    thinking: boolean,
    audioTranscription: boolean,
    draftGeneration: boolean,
  }),
  supportedModels: array(fields({ id: string, name: string })),
  webSearch: optional(fields({ available: boolean, provider: string })),
  transcription: optional(fields({ available: boolean, provider: string })),
  tts: optional(fields({ available: boolean, provider: string, streaming: optional(boolean), storedVoices: optional(boolean), voiceCloning: optional(boolean), designedVoices: optional(number), clonedVoices: optional(number), designedVoiceLifecycle: optional(fields({ active: number, consentRevoked: number, deleted: number, providerDeleteFailed: number })), sampleRetention: optional(fields({ available: boolean, retained: number, nearestExpiry: optional(string) })) })),
  draft: optional(fields({
    available: boolean, provider: string,
    model: optionalString, implementation: optionalString, tokenSource: optionalString, location: optionalString,
    tokenCached: optional(boolean),
  })),
});

export const pairingStatus = fields({
  state: connectionState,
  qrDataUrl: optionalString,
  pairingCode: optionalString,
  connectedUser: optional(connectedUser),
  error: optionalString,
  pendingDraftsCount: number,
  updatedAt: number,
  transportHealth: optional(transportHealth),
  webhookAlerts: optional(webhookAlerts),
  metaPhoneHealth: optional(metaPhoneHealth),
  llmProvider: optional(llmProvider),
});
export const disabledStatus = fields({
  state: oneOf('disabled'),
  transportMode: string,
  metaCloudConfigured: boolean,
  reason: string,
  transportHealth: optional(transportHealth),
  webhookAlerts: optional(webhookAlerts),
  metaPhoneHealth: optional(metaPhoneHealth),
  llmProvider: optional(llmProvider),
});

export function systemStatus(value: unknown): value is ReturnTypeFromStatus {
  return pairingStatus(value) || disabledStatus(value);
}
export type ReturnTypeFromStatus = ContractOutput<typeof pairingStatus> | ContractOutput<typeof disabledStatus>;

export const quotedMessage = fields({
  id: string, sender: string, senderName: optionalString, text: string, type: optionalString,
});
export const interactiveButton = fields({ id: string, title: string });
export const interactiveRow = fields({ id: string, title: string, description: optionalString });
export const interactivePayload = (value: unknown): value is InteractivePayload => {
  if (!record(value) || typeof value.body !== 'string') return false;
  if (value.kind === 'buttons') return Array.isArray(value.buttons) && value.buttons.every(interactiveButton);
  if (value.kind === 'list') {
    return typeof value.buttonLabel === 'string' && Array.isArray(value.sections) &&
      value.sections.every((section) => record(section) && Array.isArray(section.rows) && section.rows.every(interactiveRow));
  }
  return false;
};
export const locationPayload = fields({
  latitude: number, longitude: number, name: optionalString, address: optionalString,
});
export const contactPhone = fields({
  phone: string, waId: string, type: optional(oneOf('CELL', 'WORK', 'HOME', 'MAIN', 'OTHER')),
});
export const contactPayload = fields({
  displayName: string, firstName: optionalString, lastName: optionalString,
  organization: optionalString, title: optionalString,
  phones: array(contactPhone), emails: optional(strings), url: optionalString,
  address: optional(fields({
    street: optionalString, city: optionalString, region: optionalString,
    postalCode: optionalString, country: optionalString,
  })),
});
export const liveLocationPayload = fields({
  latitude: number, longitude: number, caption: optionalString,
  accuracyInMeters: optionalNumber, speedInMps: optionalNumber,
  sequenceNumber: number, timeOffsetSeconds: optionalNumber, durationSeconds: optionalNumber,
  startedAt: number, updatedAt: number, endedAt: optionalNumber,
});
export const interactiveSelection = fields({
  status: oneOf('matched', 'unknown_selection', 'stale_prompt', 'expired_prompt', 'no_prompt'),
  tapKind: oneOf('button_reply', 'list_reply', 'template_button', 'text_fallback'),
  selectedId: string, selectedTitle: string, selectedDescription: optionalString,
  promptMessageId: optionalString, promptIntentId: optionalString,
});
export const ruleAllowedValue = (value: unknown): value is { kind: 'amount'; value: number; currency?: string } | { kind: 'percent'; value: number } =>
  record(value) && typeof value.value === 'number' && Number.isFinite(value.value) &&
  (value.kind === 'percent' || (value.kind === 'amount' && (value.currency === undefined || typeof value.currency === 'string')));
export const ruleTraceMatch = fields({
  ruleId: string, via: oneOf('always', 'intent', 'keyword'), detail: optionalString,
  intentSource: optional(oneOf('previous_turn', 'classified')), action: string,
  template: optional(boolean), allowedValues: optional(array(ruleAllowedValue)),
  commitments: optional(array(oneOf('free', 'guarantee', 'refund', 'same_day'))), late: optional(boolean),
});
export const ruleTraceMiss = fields({
  ruleId: string, reason: oneOf('intent_unknown', 'intent_mismatch', 'keyword_miss'), detail: optionalString,
});
export const ruleTrace = fields({
  rulesConsidered: strings, rulesInjected: strings, matches: array(ruleTraceMatch), misses: array(ruleTraceMiss),
  intent: optionalString, intentSource: optional(oneOf('previous_turn', 'classified')),
});
export const claimEvidenceRecord = fields({
  claim: string, kind: oneOf('amount', 'percent', 'commitment', 'words'),
  value: optionalNumber, currency: optionalString,
  verdict: oneOf('verified', 'unverified'), source: optionalString,
  excerpt: optionalString, location: optionalString,
});
export const claimGateTrace = fields({ claims: strings, unverified: strings, evidence: strings, records: optional(array(claimEvidenceRecord)) });
export const mediaAffordance = fields({
  available: boolean,
  kind: oneOf('image', 'video', 'audio', 'document', 'sticker'),
  state: oneOf('available', 'cached', 'expired', 'revoked', 'too_large'),
  messageId: string, chatId: string,
  mimetype: optionalString, fileName: optionalString,
  sizeBytes: optionalNumber, durationSeconds: optionalNumber,
  width: optionalNumber, height: optionalNumber, hasThumbnail: optional(boolean),
});

export const chatMessage = fields({
  id: string, chatId: string, sender: string, senderName: optionalString, text: string,
  timestamp: number, isFromMe: boolean, type: oneOf('text', 'audio', 'image', 'video', 'document', 'sticker', 'other', 'call', 'poll', 'location', 'contact', 'live-location'),
  mediaUrl: optionalString, mediaAffordance: optional(mediaAffordance), transcription: optionalString, replyToId: optionalString,
  quotedMessage: optional(quotedMessage), reactions: optional(strings),
  status: optional(oneOf('pending', 'sent', 'delivered', 'read')), sendIntentId: optionalString,
  deliveryState: optional(oneOf('queued', 'attempting', 'uncertain', 'failed')),
  lastAttemptAt: optionalNumber, nativeMessageId: optionalString,
  interactive: optional(interactivePayload), location: optional(locationPayload), contact: optional(contactPayload),
  sharedContacts: optional(array(contactPayload)), liveLocation: optional(liveLocationPayload),
  interactiveSelection: optional(interactiveSelection),
  nativeChoice: optional(isNativeChoiceReceipt), poll: optional(isPollSnapshot), ruleTrace: optional(ruleTrace), claimGate: optional(claimGateTrace),
});

// #578: search hits nest a context window of hits, so the contract is recursive.
export const messageSearchHit: ResponseContract<MessageSearchHit> = fields({
  messageId: string, id: string, chatId: string, chatName: optionalString,
  senderJid: string, sender: string, from: string, senderName: string,
  nameSource: oneOf('owner', 'dossier', 'chat', 'push_name', 'phone', 'jid'),
  provenance: fields({ origin: oneOf('customer', 'owner', 'agent', 'system'), chatId: string, messageId: string }),
  timestamp: string, timestampMs: number, isFromMe: boolean,
  type: oneOf('text', 'audio', 'image', 'video', 'document', 'sticker', 'other', 'call', 'poll', 'location', 'contact', 'live-location'),
  text: string, transcription: optionalString, mediaAvailable: boolean,
  media: optional(fields({ kind: oneOf('text', 'audio', 'image', 'video', 'document', 'sticker', 'other', 'call', 'poll', 'location', 'contact', 'live-location'), messageId: string, chatId: string })),
  quotedMessageId: optionalString, reactions: optional(strings),
  status: optional(oneOf('pending', 'sent', 'delivered', 'read')),
  edited: boolean, deleted: boolean, historical: boolean,
  isAnchor: optional((value): value is true => value === true),
  context: optional(fields({
    messages: array((value): value is MessageSearchHit => messageSearchHit(value)),
    hasMoreBefore: boolean, hasMoreAfter: boolean,
  })),
});

export const chatSummary = fields({
  id: string, name: string, phoneNumber: optionalString, unreadCount: number, lastMessage: optionalString,
  lastTimestamp: optionalNumber, isGroup: boolean, agentMode: oneOf('autopilot', 'copilot', 'human'),
  avatarUrl: optionalString, groupPolicy: optional(oneOf('all', 'assist', 'mentions_only', 'off')),
  conversationStatus: optional(oneOf('open', 'pending', 'resolved')), assignee: optionalString,
  statusChangedAt: optionalNumber, resolvedAt: optionalNumber, reopenedAt: optionalNumber,
  reopenCount: optionalNumber, lifecycleVersion: optionalNumber, firstInboundAt: optionalNumber,
  firstResponseAt: optionalNumber, firstResponseKind: optional(oneOf('human', 'agent', 'unknown')),
  firstHumanResponseAt: optionalNumber,
  sla: optional(fields({
    stage: oneOf('ok', 'pickup_breached', 'first_response_breached', 'resolution_breached', 'escalated', 'expired'),
    breaches: array((value): value is 'pickup' | 'first_response' | 'resolution' | 'escalation' | 'expiry' =>
      value === 'pickup' || value === 'first_response' || value === 'resolution' || value === 'escalation' || value === 'expiry'),
    escalationCount: number,
    sourceReason: oneOf('pending', 'human_mode', 'held_draft', 'assigned'),
    nextDeadlineAt: optionalNumber,
    pickupDueAt: optionalNumber,
    firstResponseDueAt: optionalNumber,
    resolutionDueAt: optionalNumber,
    escalationDueAt: optionalNumber,
    expiryDueAt: optionalNumber,
    autoResumedAt: optionalNumber,
    resolvedAt: optionalNumber,
  })),
  // #585: discovery enrichment on paged chat-list responses.
  contact: optional(fields({
    name: string,
    stage: oneOf('lead', 'qualified', 'negotiation', 'customer', 'vip', 'archived'),
    tags: strings,
  })),
  lastMessageExcerpt: optionalString,
  excerptTruncated: optional(boolean),
  excerptProvenance: optional(oneOf('untrusted')),
  observedParticipantCount: optionalNumber,
});

export const modelRouting = fields({
  selectedModel: string, tier: oneOf('trivial', 'standard', 'complex'), confidence: number,
  routerLatencyMs: number, reason: string, bypassed: optional(boolean),
});
export const automationStandDown = fields({
  reason: oneOf('automation_already_replied', 'automation_dispatch_unknown'), outcome: oneOf('draft', 'suppressed'),
  disposition: oneOf('dispatched', 'unknown'), ruleIds: strings,
  dispatchedCount: number, failedCount: number, unknownCount: number,
  heldDraftId: optionalString, expiresAt: optionalNumber, suppressedReaction: optional(boolean),
  alreadyHeld: optional(boolean), handoffNote: string,
});
export const draftHold = fields({
  kind: oneOf('automation_standdown'), reason: oneOf('automation_already_replied', 'automation_dispatch_unknown'),
  disposition: oneOf('dispatched', 'unknown'), ruleIds: strings, heldAt: number, handoffNote: string,
});
export const agentDecision = fields({
  action: oneOf('reply', 'draft', 'ignore', 'human', 'act'), intent: string, replyText: optionalString,
  reasoning: string, confidence: number, simulatedDelayMs: number, suggestedReaction: optionalString,
  poll: optional(isPollPayload),
  modelRouting: optional(modelRouting), automationStandDown: optional(automationStandDown), claimGate: optional(claimGateTrace), ruleTrace: optional(ruleTrace),
});
export const pendingToolCall = fields({
  namespacedName: string, serverName: string, toolName: string, args: record,
  risk: oneOf('readOnly', 'mutating'), reason: optionalString, proposedFollowUp: optionalString,
});
export const agentDraft = fields({
  id: string, chatId: string, incomingMessageId: string, incomingText: string, proposedReply: string,
  sendAsVoiceNote: optional(boolean), reasoning: string, confidence: number,
  status: oneOf('pending', 'approved', 'rejected', 'sent', 'expired'), createdAt: number,
  expiresAt: optionalNumber, hold: optional(draftHold),
  modelRouting: optional(modelRouting), toolCall: optional(pendingToolCall), claimGate: optional(claimGateTrace), ruleTrace: optional(ruleTrace),
  interactive: optional(interactivePayload), poll: optional(isPollPayload),
  shareSelection: optional(fields({ kind: oneOf('location', 'contact'), sourceId: string })),
});
export const dossierFactRecord = fields({
  id: string, text: string, sourceMessageIds: strings,
  provenance: oneOf('extraction', 'operator', 'unknown'),
  status: oneOf('active', 'stale', 'retracted', 'superseded'),
  createdAt: number, updatedAt: number,
  staleSince: optionalNumber, retractedAt: optionalNumber,
  retractReason: optional(oneOf('source_edited', 'source_deleted', 'support_vanished', 'operator')),
  supersededById: optionalString,
});
export const dossier = fields({
  chatId: string, name: string, phone: optionalString,
  stage: optional(oneOf('lead', 'qualified', 'negotiation', 'customer', 'vip', 'archived')),
  facts: strings, commitments: strings,
  factRecords: optional(array(dossierFactRecord)),
  commitmentRecords: optional(array(dossierFactRecord)),
  preferredTone: optionalString, notes: optionalString, updatedAt: number,
});

export const persona = fields({
  name: string, language: string, tone: string, systemPrompt: string, rules: strings, model: string,
  temperature: number, minConfidence: number, simulateTypingDelay: boolean, minTypingDelayMs: number,
  calibratedGateIntents: optional(strings), calibratedGateTargetErrorRate: optionalNumber,
  maxTypingDelayMs: number, voiceName: optionalString, reactions: optional(oneOf('on', 'off')),
  callAutoReject: optional(boolean), callFallbackText: optionalString, callFallbackCooldownMinutes: optionalNumber,
  callFallbackMode: optional(oneOf('text', 'voice', 'voice+text')), callFallbackVoiceText: optionalString,
  businessHours: optional(fields({
    enabled: boolean, timeZone: string, startHour: number, endHour: number,
    days: array(number), outOfHoursText: string, greetingEnabled: boolean, greetingText: string,
    greetingButtons: array(fields({
      id: string, title: string, intent: oneOf('general_faq', 'booking_request', 'human_handoff'),
    })),
    sessionWindowMinutes: number,
  })),
  groupAntiForward: optional(fields({
    enabled: boolean,
    groups: array(fields({
      groupId: string, mode: oneOf('flag', 'sales-guard'),
      exemptSenders: strings, exemptChannels: strings,
    })),
  })),
  linkPreviews: optional(boolean),
  catalogLink: optionalString,
  replyDelayMinSeconds: optionalNumber, replyDelayMaxSeconds: optionalNumber,
  presenceAwareTurnTaking: optional(boolean), presenceMode: optional(oneOf('always_online', 'online_when_replying')), voiceReplyMode: optional(oneOf('when_asked', 'mirror')),
  outboundGateEnabled: optional(boolean), outboundPerMinute: optionalNumber, outboundPerHour: optionalNumber,
  outboundPerDay: optionalNumber, outboundWarmupEnabled: optional(boolean), outboundWarmupDays: optionalNumber,
  outboundWarmupStartPercent: optionalNumber, outboundAllowColdOutreach: optional(boolean),
  outboundAutoPauseEnabled: optional(boolean), outboundOptOutSpikeThreshold: optionalNumber,
  outboundDisconnectThreshold: optionalNumber, outboundLowReplyMinSample: optionalNumber,
  outboundLowReplyRatePercent: optionalNumber,
  whatsappVerificationEnabled: optional(boolean), whatsappVerificationPositiveTtlDays: optionalNumber, whatsappVerificationNegativeTtlDays: optionalNumber,
  businessLocations: optional(array(fields({ id: string, label: string, enabled: boolean, location: locationPayload }))),
  shareableContactCards: optional(array(fields({
    id: string, label: string, enabled: boolean, card: contactPayload,
    sourceContactId: optionalString,
    sharedFields: optional(array(oneOf('name', 'phone', 'organization', 'title', 'email', 'url', 'address'))),
  }))),
  voiceProfiles: optional(array(fields({id:string,name:string,voice:string,model:oneOf("gemini-3.8-flash-tts","gemini-3.8-flash-lite-tts"),style:string,enabled:boolean,designed:optional(fields({provider:oneOf("google"),providerVoiceId:string,createdBy:oneOf("owner","mcp"),createdAt:string,consent:fields({attested:trueLiteral,statement:oneOf("synthetic-voice-design-v1","voice-clone-consent-v1"),attestedAt:string}),clone:optional(fields({sampleOwnership:oneOf("own_voice","consented_donor"),donorConsentAttested:optional(trueLiteral),sourceAudioSha256:string,consentAudioSha256:string,sourceAudioBytes:number,consentAudioBytes:number,sampleFormat:oneOf("wav-pcm16-mono-24khz"),uploadedBy:oneOf("owner","mcp"),uploadedAt:string,consentVerifiedByProvider:trueLiteral,samplesRetained:boolean,retentionConsentAttested:optional(trueLiteral),donorRetentionConsentAttested:optional(trueLiteral),retainedAt:optional(string),retentionExpiresAt:optional(string)})),lifecycle:optional(fields({state:oneOf("consent_revoked","deleted","provider_delete_failed"),updatedAt:string,updatedBy:oneOf("owner","mcp"),providerDeleteStatus:optional(oneOf("deleted","already_absent","failed","unsupported")),providerDeleteError:optional(string),erasurePending:optional(trueLiteral)})),usage:optional(fields({synthesisCount:number,lastUsedAt:optional(string)}))}))}))),
});
export const policy = fields({
  version: number, defaultAction: string, minConfidence: number,
  rules: array(fields({ id: string, intent: string, effect: oneOf('allow', 'require_approval', 'deny'), action: optionalString })),
});

export const funnelMode = oneOf('ALL_SETTLED', 'FIRST_SUCCESS', 'QUORUM');
export const funnelMethod = fields({
  method: string, description: string, mode: funnelMode,
  targets: array(fields({ id: string, name: string, enabled: optional(boolean), method: optionalString, timeoutMs: optionalNumber })),
  timeoutMs: number, quorumCount: optionalNumber,
});
export const circuitBreaker = fields({
  targetId: string, state: oneOf('CLOSED', 'OPEN', 'HALF_OPEN'),
  consecutiveFailures: number, consecutiveSuccesses: number, totalCalls: number, totalFailures: number,
  lastFailureTime: optionalNumber, lastSuccessTime: optionalNumber, cooldownRemainingMs: optionalNumber,
});
export const funnelTargetResult = fields({
  targetId: string, targetName: string, statusCode: number, durationMs: number, success: boolean,
  data: optional(unknownElement), error: optionalString, cancelled: optional(boolean),
});
export const contactMemory = fields({ id: string, content: string, created_at: number });
export const conversationNote = fields({
  id: string, chatId: string, authorId: string, body: string, createdAt: number, updatedAt: number,
});
export const conversationFold = fields({
  id: string, chatId: string, tier: oneOf(1, 2, 3), topic: string, summary: string,
  startMessageId: string, endMessageId: string, directMessageIds: strings, sourceFoldIds: strings,
  messageCount: number, factsExtracted: strings, createdAt: number, survivedCount: optionalNumber,
  generation: optional(oneOf('young', 'old')),
});
export const contextBudget = fields({
  chatId: string, model: string, modelLimitTokens: number, targetContextBudget: number, currentTokens: number,
  tokensSaved: number, compressionRatio: number, activeFoldsCount: number, tier1Count: number, tier2Count: number,
  tier3Count: number, rawMessageCount: number, uncompressedMessageCount: number, preservedRecentCount: number,
  nudgeDecision: oneOf('idle', 'soft', 'strong'),
});

export const foldJobShape = fields({
  chatId: string, jobId: string,
  status: oneOf('processing','completed','no_eligible','failed','partial','busy'),
  fold: nullable(fields({ id: string, tier: oneOf(1,2,3), messageCount: number })),
  context: nullable(contextBudget)
});
export const foldJob: ResponseContract<ContractOutput<typeof foldJobShape>> = (value): value is ContractOutput<typeof foldJobShape> =>
  foldJobShape(value) && (value.status === 'processing'
    ? value.fold === null && value.context === null
    : value.context !== null && (value.status === 'completed' || value.status === 'partial' ? value.fold !== null : value.fold === null));
