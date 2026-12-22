import type { InteractivePayload, MessageSearchHit } from './types';
import { isNativeChoiceReceipt } from '../../../src/domain/interactive-message';
import { isPollPayload, isPollSnapshot } from '../../../src/domain/poll-message';

export type ResponseContract<T> = (value: unknown) => value is T;

type ContractOutput<T> = T extends ResponseContract<infer Value> ? Value : never;
type Fields = Record<string, ResponseContract<unknown>>;
type OptionalKeys<T extends Fields> = {
  [Key in keyof T]: undefined extends ContractOutput<T[Key]> ? Key : never;
}[keyof T];
type ContractObject<T extends Fields> = {
  [Key in Exclude<keyof T, OptionalKeys<T>>]: ContractOutput<T[Key]>;
} & {
  [Key in OptionalKeys<T>]?: ContractOutput<T[Key]>;
};

export const record = (value: unknown): value is Record<string, unknown> => {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
};

export function fields<T extends Fields>(properties: T): ResponseContract<ContractObject<T>> {
  return (value): value is ContractObject<T> => record(value)
    && Object.entries(properties).every(([key, matches]) => matches(value[key]));
}

export function array<T>(matches: ResponseContract<T>): ResponseContract<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.every(matches);
}

export function optional<T>(matches: ResponseContract<T>): ResponseContract<T | undefined> {
  return (value): value is T | undefined => value === undefined || matches(value);
}

function nullable<T>(matches: ResponseContract<T>): ResponseContract<T | null> {
  return (value): value is T | null => value === null || matches(value);
}

function oneOf<const T extends readonly (string | number)[]>(...choices: T): ResponseContract<T[number]> {
  return (value): value is T[number] => choices.some((choice) => choice === value);
}

export const string: ResponseContract<string> = (value): value is string => typeof value === 'string';
const trueLiteral: ResponseContract<true> = (value): value is true => value === true;
export const number: ResponseContract<number> = (value): value is number => typeof value === 'number' && Number.isFinite(value);
export const boolean: ResponseContract<boolean> = (value): value is boolean => typeof value === 'boolean';
const unknownElement: ResponseContract<unknown> = (_value: unknown): _value is unknown => true;
const stringRecord: ResponseContract<Record<string, string>> = (value): value is Record<string, string> =>
  record(value) && Object.values(value).every((entry) => typeof entry === 'string');
const numberRecord: ResponseContract<Record<string, number>> = (value): value is Record<string, number> =>
  record(value) && Object.values(value).every((entry) => typeof entry === 'number' && Number.isFinite(entry));
const strings = array(string);
const optionalString = optional(string);
const optionalNumber = optional(number);

const connectedUser = fields({ id: string, name: optionalString, phone: optionalString });
const connectionState = oneOf('disconnected', 'connecting', 'qr_ready', 'pairing_code_ready', 'connected', 'failed');

// #413: Meta phone quality + messaging tier with explicit freshness, or the
// classified reason it is unavailable. Stale/pending/unavailable are named
// states; the last quality/tier transition rides along for the operator.
const metaPhoneHealth = fields({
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
const transportHealth = fields({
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
const webhookAlerts = fields({
  active: number,
  acknowledged: number,
  oldestActiveAgeMs: optionalNumber,
});

// #258: active LLM provider facts; supportedModels drives the Settings model picker.
const llmProvider = fields({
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

const pairingStatus = fields({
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
const disabledStatus = fields({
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
type ReturnTypeFromStatus = ContractOutput<typeof pairingStatus> | ContractOutput<typeof disabledStatus>;

const quotedMessage = fields({
  id: string, sender: string, senderName: optionalString, text: string, type: optionalString,
});
const interactiveButton = fields({ id: string, title: string });
const interactiveRow = fields({ id: string, title: string, description: optionalString });
const interactivePayload = (value: unknown): value is InteractivePayload => {
  if (!record(value) || typeof value.body !== 'string') return false;
  if (value.kind === 'buttons') return Array.isArray(value.buttons) && value.buttons.every(interactiveButton);
  if (value.kind === 'list') {
    return typeof value.buttonLabel === 'string' && Array.isArray(value.sections) &&
      value.sections.every((section) => record(section) && Array.isArray(section.rows) && section.rows.every(interactiveRow));
  }
  return false;
};
const locationPayload = fields({
  latitude: number, longitude: number, name: optionalString, address: optionalString,
});
const contactPhone = fields({
  phone: string, waId: string, type: optional(oneOf('CELL', 'WORK', 'HOME', 'MAIN', 'OTHER')),
});
const contactPayload = fields({
  displayName: string, firstName: optionalString, lastName: optionalString,
  organization: optionalString, title: optionalString,
  phones: array(contactPhone), emails: optional(strings), url: optionalString,
  address: optional(fields({
    street: optionalString, city: optionalString, region: optionalString,
    postalCode: optionalString, country: optionalString,
  })),
});
const liveLocationPayload = fields({
  latitude: number, longitude: number, caption: optionalString,
  accuracyInMeters: optionalNumber, speedInMps: optionalNumber,
  sequenceNumber: number, timeOffsetSeconds: optionalNumber, durationSeconds: optionalNumber,
  startedAt: number, updatedAt: number, endedAt: optionalNumber,
});
const interactiveSelection = fields({
  status: oneOf('matched', 'unknown_selection', 'stale_prompt', 'expired_prompt', 'no_prompt'),
  tapKind: oneOf('button_reply', 'list_reply', 'template_button', 'text_fallback'),
  selectedId: string, selectedTitle: string, selectedDescription: optionalString,
  promptMessageId: optionalString, promptIntentId: optionalString,
});
const ruleAllowedValue = (value: unknown): value is { kind: 'amount'; value: number; currency?: string } | { kind: 'percent'; value: number } =>
  record(value) && typeof value.value === 'number' && Number.isFinite(value.value) &&
  (value.kind === 'percent' || (value.kind === 'amount' && (value.currency === undefined || typeof value.currency === 'string')));
const ruleTraceMatch = fields({
  ruleId: string, via: oneOf('always', 'intent', 'keyword'), detail: optionalString,
  intentSource: optional(oneOf('previous_turn', 'classified')), action: string,
  template: optional(boolean), allowedValues: optional(array(ruleAllowedValue)),
  commitments: optional(array(oneOf('free', 'guarantee', 'refund', 'same_day'))), late: optional(boolean),
});
const ruleTraceMiss = fields({
  ruleId: string, reason: oneOf('intent_unknown', 'intent_mismatch', 'keyword_miss'), detail: optionalString,
});
const ruleTrace = fields({
  rulesConsidered: strings, rulesInjected: strings, matches: array(ruleTraceMatch), misses: array(ruleTraceMiss),
  intent: optionalString, intentSource: optional(oneOf('previous_turn', 'classified')),
});
const claimEvidenceRecord = fields({
  claim: string, kind: oneOf('amount', 'percent', 'commitment', 'words'),
  value: optionalNumber, currency: optionalString,
  verdict: oneOf('verified', 'unverified'), source: optionalString,
});
const claimGateTrace = fields({ claims: strings, unverified: strings, evidence: strings, records: optional(array(claimEvidenceRecord)) });
const mediaAffordance = fields({
  available: boolean,
  kind: oneOf('image', 'video', 'audio', 'document', 'sticker'),
  state: oneOf('available', 'cached', 'expired', 'revoked', 'too_large'),
  messageId: string, chatId: string,
  mimetype: optionalString, fileName: optionalString,
  sizeBytes: optionalNumber, durationSeconds: optionalNumber,
  width: optionalNumber, height: optionalNumber, hasThumbnail: optional(boolean),
});

const chatMessage = fields({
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
const messageSearchHit: ResponseContract<MessageSearchHit> = fields({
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

const chatSummary = fields({
  id: string, name: string, phoneNumber: optionalString, unreadCount: number, lastMessage: optionalString,
  lastTimestamp: optionalNumber, isGroup: boolean, agentMode: oneOf('autopilot', 'copilot', 'human'),
  avatarUrl: optionalString, groupPolicy: optional(oneOf('all', 'assist', 'mentions_only', 'off')),
  conversationStatus: optional(oneOf('open', 'pending', 'resolved')), assignee: optionalString,
  statusChangedAt: optionalNumber, resolvedAt: optionalNumber, reopenedAt: optionalNumber,
  reopenCount: optionalNumber, lifecycleVersion: optionalNumber, firstInboundAt: optionalNumber,
  firstResponseAt: optionalNumber, firstResponseKind: optional(oneOf('human', 'agent', 'unknown')),
  firstHumanResponseAt: optionalNumber,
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

const modelRouting = fields({
  selectedModel: string, tier: oneOf('trivial', 'standard', 'complex'), confidence: number,
  routerLatencyMs: number, reason: string, bypassed: optional(boolean),
});
const automationStandDown = fields({
  reason: oneOf('automation_already_replied', 'automation_dispatch_unknown'), outcome: oneOf('draft', 'suppressed'),
  disposition: oneOf('dispatched', 'unknown'), ruleIds: strings,
  dispatchedCount: number, failedCount: number, unknownCount: number,
  heldDraftId: optionalString, expiresAt: optionalNumber, suppressedReaction: optional(boolean),
  alreadyHeld: optional(boolean), handoffNote: string,
});
const draftHold = fields({
  kind: oneOf('automation_standdown'), reason: oneOf('automation_already_replied', 'automation_dispatch_unknown'),
  disposition: oneOf('dispatched', 'unknown'), ruleIds: strings, heldAt: number, handoffNote: string,
});
const agentDecision = fields({
  action: oneOf('reply', 'draft', 'ignore', 'human', 'act'), intent: string, replyText: optionalString,
  reasoning: string, confidence: number, simulatedDelayMs: number, suggestedReaction: optionalString,
  poll: optional(isPollPayload),
  modelRouting: optional(modelRouting), automationStandDown: optional(automationStandDown), claimGate: optional(claimGateTrace), ruleTrace: optional(ruleTrace),
});
const pendingToolCall = fields({
  namespacedName: string, serverName: string, toolName: string, args: record,
  risk: oneOf('readOnly', 'mutating'), reason: optionalString, proposedFollowUp: optionalString,
});
const agentDraft = fields({
  id: string, chatId: string, incomingMessageId: string, incomingText: string, proposedReply: string,
  sendAsVoiceNote: optional(boolean), reasoning: string, confidence: number,
  status: oneOf('pending', 'approved', 'rejected', 'sent', 'expired'), createdAt: number,
  expiresAt: optionalNumber, hold: optional(draftHold),
  modelRouting: optional(modelRouting), toolCall: optional(pendingToolCall), claimGate: optional(claimGateTrace), ruleTrace: optional(ruleTrace),
  interactive: optional(interactivePayload), poll: optional(isPollPayload),
  shareSelection: optional(fields({ kind: oneOf('location', 'contact'), sourceId: string })),
});
const dossierFactRecord = fields({
  id: string, text: string, sourceMessageIds: strings,
  provenance: oneOf('extraction', 'operator', 'unknown'),
  status: oneOf('active', 'stale', 'retracted', 'superseded'),
  createdAt: number, updatedAt: number,
  staleSince: optionalNumber, retractedAt: optionalNumber,
  retractReason: optional(oneOf('source_edited', 'source_deleted', 'support_vanished', 'operator')),
  supersededById: optionalString,
});
const dossier = fields({
  chatId: string, name: string, phone: optionalString,
  stage: optional(oneOf('lead', 'qualified', 'negotiation', 'customer', 'vip', 'archived')),
  facts: strings, commitments: strings,
  factRecords: optional(array(dossierFactRecord)),
  commitmentRecords: optional(array(dossierFactRecord)),
  preferredTone: optionalString, notes: optionalString, updatedAt: number,
});

const persona = fields({
  name: string, language: string, tone: string, systemPrompt: string, rules: strings, model: string,
  temperature: number, minConfidence: number, simulateTypingDelay: boolean, minTypingDelayMs: number,
  calibratedGateIntents: optional(strings), calibratedGateTargetErrorRate: optionalNumber,
  maxTypingDelayMs: number, voiceName: optionalString, reactions: optional(oneOf('on', 'off')),
  callAutoReject: optional(boolean), callFallbackText: optionalString, callFallbackCooldownMinutes: optionalNumber,
  linkPreviews: optional(boolean),
  replyDelayMinSeconds: optionalNumber, replyDelayMaxSeconds: optionalNumber,
  presenceAwareTurnTaking: optional(boolean), presenceMode: optional(oneOf('always_online', 'online_when_replying')),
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
const policy = fields({
  version: number, defaultAction: string, minConfidence: number,
  rules: array(fields({ id: string, intent: string, effect: oneOf('allow', 'require_approval', 'deny'), action: optionalString })),
});

const funnelMode = oneOf('ALL_SETTLED', 'FIRST_SUCCESS', 'QUORUM');
const funnelMethod = fields({
  method: string, description: string, mode: funnelMode,
  targets: array(fields({ id: string, name: string, enabled: optional(boolean), method: optionalString, timeoutMs: optionalNumber })),
  timeoutMs: number, quorumCount: optionalNumber,
});
const circuitBreaker = fields({
  targetId: string, state: oneOf('CLOSED', 'OPEN', 'HALF_OPEN'),
  consecutiveFailures: number, consecutiveSuccesses: number, totalCalls: number, totalFailures: number,
  lastFailureTime: optionalNumber, lastSuccessTime: optionalNumber, cooldownRemainingMs: optionalNumber,
});
const funnelTargetResult = fields({
  targetId: string, targetName: string, statusCode: number, durationMs: number, success: boolean,
  data: optional(unknownElement), error: optionalString, cancelled: optional(boolean),
});
const contactMemory = fields({ id: string, content: string, created_at: number });
const conversationFold = fields({
  id: string, chatId: string, tier: oneOf(1, 2, 3), topic: string, summary: string,
  startMessageId: string, endMessageId: string, directMessageIds: strings, sourceFoldIds: strings,
  messageCount: number, factsExtracted: strings, createdAt: number, survivedCount: optionalNumber,
  generation: optional(oneOf('young', 'old')),
});
const contextBudget = fields({
  chatId: string, model: string, modelLimitTokens: number, targetContextBudget: number, currentTokens: number,
  tokensSaved: number, compressionRatio: number, activeFoldsCount: number, tier1Count: number, tier2Count: number,
  tier3Count: number, rawMessageCount: number, uncompressedMessageCount: number, preservedRecentCount: number,
  nudgeDecision: oneOf('idle', 'soft', 'strong'),
});

const foldJobShape = fields({
  chatId: string, jobId: string,
  status: oneOf('processing','completed','no_eligible','failed','partial','busy'),
  fold: nullable(fields({ id: string, tier: oneOf(1,2,3), messageCount: number })),
  context: nullable(contextBudget)
});
const foldJob: ResponseContract<ContractOutput<typeof foldJobShape>> = (value): value is ContractOutput<typeof foldJobShape> =>
  foldJobShape(value) && (value.status === 'processing'
    ? value.fold === null && value.context === null
    : value.context !== null && (value.status === 'completed' || value.status === 'partial' ? value.fold !== null : value.fold === null));

const broadcastContent = fields({
  kind: oneOf('text', 'image', 'video', 'document', 'voice_note', 'template'), messageGoal: string,
  compositionMode: optional(oneOf('conversation','template')),
  brief: optional(fields({cta:string,tone:string,constraints:string,useBrandKnowledge:boolean})),
  personalization: optional(fields({nameSource:string,historyCount:number,brandSources:number,nameConfidence:optionalNumber,lastSnippet:optionalString})),
  mediaUrl: optionalString, mediaBase64: optionalString, mimeType: optionalString, fileName: optionalString,
  templateName: optionalString, templateLanguage: optionalString,
  templateHeaderMediaType: optional(oneOf('image', 'video', 'document')), templateHeaderMediaUrl: optionalString,
  templateHeaderVariable: optional(fields({ source: oneOf('contact', 'explicit'), field: optionalString, name: optionalString })),
  templateButtons: optional(array(fields({ type: oneOf('url', 'quick_reply'), text: string, urlOrPayload: optionalString }))),
  templateBody: optionalString,
  templateVariables: optional(array(fields({ source: oneOf('contact', 'explicit'), field: optionalString, name: optionalString }))),
  templateVariableValues: optional(stringRecord),
});
const metaTemplateSummary = fields({
  name: string, language: string,
  status: oneOf('approved', 'pending', 'rejected', 'paused', 'disabled', 'unknown'),
  providerStatus: string, providerId: optionalString, category: optionalString,
  qualityScore: optionalString, rejectedReason: optionalString,
  bodyVariableCount: optionalNumber, headerFormat: optionalString, headerVariableCount: optionalNumber,
  lastSyncedAt: number, missingSince: optionalNumber,
  sendable: boolean, stale: boolean, blockReason: nullable(string),
});
const metaTemplateSync = nullable(fields({
  lastSyncAt: number, lastSyncComplete: boolean, templateCount: number,
  lastError: optionalString, lastErrorAt: optionalNumber,
}));
const broadcastStats = fields({
  total: number, draft: number, approved: number, queued: number, sent: number, delivered: number,
  read: number, replied: number, followedUp: number, skipped: number, failed: number, optedOut: number,
});
const broadcastCampaign = fields({
  id: string, name: string, goal: string, transport: oneOf('auto', 'baileys', 'meta-cloud'),
  approvalMode: oneOf('preview_approve', 'autonomous'),
  status: oneOf('draft', 'approved', 'running', 'paused', 'completed', 'cancelled'),
  richContent: broadcastContent,
  followUp: fields({
    enabled: boolean, delayMinutes: number, maxFollowUps: number,
    triggerOn: oneOf('read_no_reply', 'delivered_no_reply'), messagePrompt: string,
  }),
  createdBy: oneOf('owner', 'agent'), createdAt: number, updatedAt: number, stats: broadcastStats,
});
const broadcastRecipient = fields({
  id: string, campaignId: string, chatId: string, contactName: string, phoneNumber: optionalString,
  transportUsed: optional(oneOf('baileys', 'meta-cloud')), personalizedText: string, followUpCount: number,
  status: oneOf('draft', 'approved', 'queued', 'sent', 'delivered', 'read', 'replied', 'followed_up', 'skipped', 'failed', 'opted_out'),
  error: optionalString, richContent: optional(broadcastContent), sentAt: optionalNumber, deliveredAt: optionalNumber, readAt: optionalNumber, repliedAt: optionalNumber,
});
const statusPostStats = fields({
  postId: string, audienceCount: number, delivered: number, viewed: number, viewRate: number,
});
const statusPost = fields({
  id: string, kind: oneOf('text', 'image', 'video'), text: string,
  mediaUrl: optionalString, backgroundColor: optionalString, font: optionalNumber,
  audienceFilter: record,
  status: oneOf('scheduled', 'posting', 'posted', 'expired', 'cancelled', 'deleted', 'failed', 'uncertain'),
  scheduledAt: number, postedAt: optionalNumber, expiresAt: optionalNumber,
  nativeMessageId: optionalString, audienceCount: optionalNumber, failureReason: optionalString,
  revision: number, createdBy: oneOf('owner', 'agent'), createdAt: number, updatedAt: number,
  stats: statusPostStats,
});
const statusPostView = fields({
  postId: string, viewerJid: string, deliveredAt: optionalNumber, viewedAt: optionalNumber,
});
const eligibleBroadcastContact = fields({
  chatId: string, name: string, phoneNumber: optionalString, stage: string, messageCount: number, lastMessageAtMs: optionalNumber, nameSource: optional(oneOf("inferred_from_chat","contact","unknown")), nameConfidence: optionalNumber, lastSnippet: optionalString,
});

const brandAuthority = oneOf('official', 'working', 'external');
const brandSourceType = oneOf('faq', 'text', 'csv');
const brandSource = fields({sourceId:string,type:brandSourceType,locator:string,authority:brandAuthority,versionId:string,lastChecked:number});
const brandEvidence = fields({sourceId:string,versionId:string,text:string,location:string,authority:brandAuthority,lastChecked:number,score:number});

const compactionProposal = fields({
  id: string, createdAt: number, originalRules: strings, proposedRules: strings, droppedRules: strings,
});

const fastDecisionConcordance = fields({ compared: number, agreed: number, rate: nullable(number) });
const fastDecisionCard = fields({
  id: string,
  family: oneOf('replace', 'add', 'cascade'),
  incumbent: string,
  observeOnly: boolean,
  storedState: nullable(oneOf('off', 'observing', 'deciding')),
  effectiveState: oneOf('off', 'observing', 'deciding'),
  blockers: strings,
  checklist: array(fields({ id: string, label: string, met: boolean, detail: string })),
  concordance: fields({ d7: fastDecisionConcordance, d30: fastDecisionConcordance, replay: fastDecisionConcordance }),
  coverage: fields({ count30d: number, rate30d: number, byReason: record }),
  latency: fields({ avgMs: nullable(number), p95Ms: nullable(number) }),
  costMicroUsd30d: number,
  breaker: fields({ state: oneOf('closed', 'open', 'half_open'), consecutiveFailures: number }),
  lastObservationAt: nullable(number),
});

const interactiveSendShape = fields({
  success: boolean,
  state: oneOf('queued', 'attempting', 'accepted', 'delivered', 'read', 'uncertain', 'failed', 'superseded'),
  intentId: string,
  message: optional(chatMessage),
  needsReconciliation: boolean,
});

const sendInteractive: ResponseContract<ContractOutput<typeof interactiveSendShape>> = (
  value,
): value is ContractOutput<typeof interactiveSendShape> => interactiveSendShape(value)
  && value.intentId.trim().length > 0
  && value.success === ['accepted', 'delivered', 'read'].includes(value.state)
  && value.needsReconciliation === (value.state === 'uncertain');
const promptVersionSummary = fields({
  id: string,
  layer: oneOf('platform', 'tenant', 'campaign'),
  version: number,
  contentHash: string,
  createdAt: number,
  publishedAt: optionalNumber,
  baseVersionId: optionalString,
  pointed: boolean,
});

const calibrationBucket = fields({
  min: number, max: number, decided: number, acceptedAsIs: number,
  acceptedEdited: number, rejected: number,
  acceptanceRate: nullable(number), wilsonLowerBound: number,
});
const calibrationThresholdError = fields({
  decided: number, errors: number, rate: nullable(number),
});
const calibrationIntent = fields({
  intent: string, decisions: number, drafted: number, autoSent: number,
  coverage: nullable(number), decided: number, acceptedAsIs: number,
  acceptedEdited: number, rejected: number, expired: number, pending: number,
  acceptanceRate: nullable(number), wilsonLowerBound: number,
  estimatedErrorAtThreshold: calibrationThresholdError,
  calibrationReady: boolean, customerReplyRate: nullable(number),
  buckets: array(calibrationBucket),
});

// #297 slice 1c: the shadow report is evidence only — the contract pins
// `applied` to false so a response claiming otherwise fails closed.
const falseLiteral: ResponseContract<false> = (value): value is false => value === false;
const shadowProjection = fields({
  threshold: number, decidedAtOrAbove: number, errorsAtOrAbove: number,
  errorRate: nullable(number), errorUpperBound: number, coverage: nullable(number),
});
const shadowCandidate = fields({
  threshold: number, sample: number, errors: number,
  errorRate: nullable(number), errorUpperBound: number,
  meetsSample: boolean, meetsTarget: boolean, qualifies: boolean,
});
const shadowScope = fields({
  intent: nullable(string),
  status: oneOf('candidate_found', 'insufficient_data', 'no_qualifying_threshold'),
  decided: number, acceptedAsIs: number, errors: number, minSample: number,
  candidateThreshold: nullable(number),
  direction: nullable(oneOf('raise', 'lower', 'same')),
  clampedByRaiseOnlyFloor: boolean,
  current: shadowProjection,
  candidate: nullable(shadowProjection),
  deltas: nullable(fields({
    coverageDelta: nullable(number), errorRateDelta: nullable(number), errorUpperBoundDelta: number,
  })),
  frontier: array(shadowCandidate),
});


// #497: native poll results carry voter JIDs for the owner surfaces; the
// message snapshot (chatMessage.poll) stays tally-only.
const pollOptionTally = fields({ index: number, name: string, votes: number, voters: strings });
const pollResults = fields({
  pollMessageId: string, chatId: string, question: string, options: array(pollOptionTally),
  selectableCount: number, state: oneOf('open', 'closed', 'expired'), totalVoters: number,
  createdAt: number, expiresAt: optionalNumber, closedAt: optionalNumber,
  undecryptableVotes: number, invalidVotes: number,
});
const pollSendShape = fields({
  success: boolean,
  state: oneOf('queued', 'attempting', 'accepted', 'delivered', 'read', 'uncertain', 'failed', 'superseded'),
  intentId: string,
  message: optional(chatMessage),
  pollMessageId: optionalString,
  needsReconciliation: boolean,
});
const sendPoll: ResponseContract<ContractOutput<typeof pollSendShape>> = (
  value,
): value is ContractOutput<typeof pollSendShape> => pollSendShape(value)
  && value.intentId.trim().length > 0
  && value.success === ['accepted', 'delivered', 'read'].includes(value.state)
  && value.needsReconciliation === (value.state === 'uncertain');
/** #498: location/contact owner sends answer with the same receipt shape. */
const sendLocationContact: ResponseContract<ContractOutput<typeof interactiveSendShape>> = sendInteractive;

// #504: owner live-share session views and outcomes.
const liveShareSession = fields({
  id: string, chatId: string, state: oneOf('active', 'ended'),
  anchorMessageId: optionalString, caption: optionalString,
  durationSeconds: number, startedAt: number, expiresAt: number,
  endedAt: optionalNumber, endReason: optionalString,
  lastSequence: number, lastClientSequence: number,
  latitude: number, longitude: number, lastSentAt: number, lastUpdateAt: number,
});
const liveShareStart: ResponseContract<{ session: ContractOutput<typeof liveShareSession> }> =
  fields({ session: liveShareSession });
const liveShareUpdate: ResponseContract<{ outcome: string; session: ContractOutput<typeof liveShareSession> | null }> =
  fields({ outcome: string, session: nullable(liveShareSession) });
const liveShareStop: ResponseContract<{ outcome: string; session: ContractOutput<typeof liveShareSession> | null }> =
  fields({ outcome: string, session: nullable(liveShareSession) });
const liveShareStatus: ResponseContract<{ session: ContractOutput<typeof liveShareSession> | null }> =
  fields({ session: nullable(liveShareSession) });

/** #622: share sends answer with the same receipt plus the source id. */
const shareSendShape = fields({
  success: boolean,
  state: string,
  intentId: string,
  message: optional(chatMessage),
  sourceId: string,
  needsReconciliation: boolean,
});
const sendShareable: ResponseContract<ContractOutput<typeof shareSendShape>> = (
  value,
): value is ContractOutput<typeof shareSendShape> => shareSendShape(value)
  && value.intentId.trim().length > 0
  && value.success === ['accepted', 'delivered', 'read'].includes(value.state)
  && value.needsReconciliation === (value.state === 'uncertain');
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
};
