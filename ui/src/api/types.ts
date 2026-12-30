import type { NativeChoiceReceipt } from '../../../src/domain/interactive-message';
import type { PollPayload, PollResults, PollSnapshot } from '../../../src/domain/poll-message';

export type { PollPayload, PollResults, PollSnapshot };
import type { ContactCardPayload, LiveLocationPayload, LocationPayload } from '../../../src/domain/location-contact-message';

export type AgentMode = 'autopilot' | 'copilot' | 'human';
/** #292: when the assistant may speak in a group; absent on groups stored before the rule existed. */
export type GroupPolicy = 'all' | 'assist' | 'mentions_only' | 'off';

export interface QuotedMessageInfo {
  id: string;
  sender: string;
  senderName?: string;
  text: string;
  type?: string;
  /** #495: the quoted message was edited; text is the corrected text. */
  edited?: boolean;
  /** #495: the quoted message was deleted; text carries no content. */
  deleted?: boolean;
}

/** #418: reply buttons / list offered to the customer (Meta Cloud native, Baileys numbered text). */
export type InteractivePayload =
  | { kind: 'buttons'; body: string; header?: string; footer?: string; buttons: Array<{ id: string; title: string }> }
  | {
      kind: 'list'; body: string; header?: string; footer?: string; buttonLabel: string;
      sections: Array<{ title?: string; rows: Array<{ id: string; title: string; description?: string }> }>;
    };

export interface InteractiveSelection {
  status: 'matched' | 'unknown_selection' | 'stale_prompt' | 'expired_prompt' | 'no_prompt';
  tapKind: 'button_reply' | 'list_reply' | 'template_button' | 'text_fallback';
  selectedId: string;
  selectedTitle: string;
  selectedDescription?: string;
  promptMessageId?: string;
  promptIntentId?: string;
}

/** #579: durable media descriptor metadata riding on message reads. */
export interface MediaAffordance {
  available: boolean;
  kind: 'image' | 'video' | 'audio' | 'document' | 'sticker';
  state: 'available' | 'cached' | 'expired' | 'revoked' | 'too_large';
  messageId: string;
  chatId: string;
  mimetype?: string;
  fileName?: string;
  sizeBytes?: number;
  durationSeconds?: number;
  width?: number;
  height?: number;
  hasThumbnail?: boolean;
}

export interface ChatMessage {
  id: string;
  chatId: string;
  sender: string;
  senderName?: string;
  text: string;
  timestamp: number;
  isFromMe: boolean;
  type: 'text' | 'audio' | 'image' | 'video' | 'document' | 'sticker' | 'other' | 'call' | 'poll' | 'location' | 'contact' | 'live-location';
  mediaUrl?: string;
  /** #579: lazy-media affordance; bytes load on demand through the media endpoint. */
  mediaAffordance?: MediaAffordance;
  transcription?: string;
  replyToId?: string;
  quotedMessage?: QuotedMessageInfo;
  reactions?: string[];
  status?: 'pending' | 'sent' | 'delivered' | 'read';
  /** #495: sender edit/delete state; a deleted message renders as a tombstone. */
  editedAt?: number;
  editCount?: number;
  deletedAt?: number;
  sendIntentId?: string;
  deliveryState?: 'queued' | 'attempting' | 'uncertain' | 'failed';
  lastAttemptAt?: number;
  nativeMessageId?: string;
  interactive?: InteractivePayload;
  /** #498: outbound location this message carried. */
  location?: LocationPayload;
  /** #498: outbound contact card this message carried. */
  contact?: ContactCardPayload;
  /** #622: every card an inbound contacts-array carried; `contact` is the first. */
  sharedContacts?: ContactCardPayload[];
  /** #504: live-share state on the anchor message; updates fold into it. */
  liveLocation?: LiveLocationPayload;
  interactiveSelection?: InteractiveSelection;
  nativeChoice?: NativeChoiceReceipt;
  /** #497: live native-poll snapshot rendered as tally rows in the thread. */
  poll?: PollSnapshot;
  /** #321: on an outbound reply, the rule trace of the turn that produced it. */
  ruleTrace?: DecisionRuleTrace;
  claimGate?: ClaimGateTrace;
}

/** #578: one cross-chat search hit, shaped by the server search core. */
export interface MessageSearchHit {
  messageId: string;
  id: string;
  chatId: string;
  chatName?: string;
  senderJid: string;
  sender: string;
  from: string;
  senderName: string;
  nameSource: 'owner' | 'dossier' | 'chat' | 'push_name' | 'phone' | 'jid';
  provenance: { origin: 'customer' | 'owner' | 'agent' | 'system'; chatId: string; messageId: string };
  timestamp: string;
  timestampMs: number;
  isFromMe: boolean;
  type: ChatMessage['type'];
  text: string;
  transcription?: string;
  mediaAvailable: boolean;
  media?: { kind: ChatMessage['type']; messageId: string; chatId: string };
  quotedMessageId?: string;
  reactions?: string[];
  status?: ChatMessage['status'];
  edited: boolean;
  deleted: boolean;
  historical: boolean;
  isAnchor?: true;
  context?: { messages: MessageSearchHit[]; hasMoreBefore: boolean; hasMoreAfter: boolean };
}

export interface MessageSearchPage {
  hits: MessageSearchHit[];
  nextCursor: string | null;
  hasMore: boolean;
  limit: number;
  queryTokens: string[];
  index: 'fts5';
}

export interface MessageContextResult {
  anchor: MessageSearchHit;
  messages: MessageSearchHit[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
}

export interface MessageSearchQuery {
  q?: string;
  matchMode?: 'all' | 'any';
  chatId?: string;
  senderJid?: string;
  senderPhone?: string;
  after?: number;
  before?: number;
  direction?: 'incoming' | 'outgoing';
  type?: ChatMessage['type'];
  hasMedia?: boolean;
  limit?: number;
  cursor?: string;
}

/** #419: conversation lifecycle status, independent of agentMode. */
export type ConversationStatus = 'open' | 'pending' | 'resolved';
export type FirstResponseKind = 'human' | 'agent' | 'unknown';
export type SlaStage = 'ok' | 'pickup_breached' | 'first_response_breached' | 'resolution_breached' | 'escalated' | 'expired';
export type SlaRung = 'pickup' | 'first_response' | 'resolution' | 'escalation' | 'expiry';

export interface ChatSlaSummary {
  stage: SlaStage;
  breaches: SlaRung[];
  escalationCount: number;
  sourceReason: 'pending' | 'human_mode' | 'held_draft' | 'assigned';
  nextDeadlineAt?: number;
  pickupDueAt?: number;
  firstResponseDueAt?: number;
  resolutionDueAt?: number;
  escalationDueAt?: number;
  expiryDueAt?: number;
  autoResumedAt?: number;
  resolvedAt?: number;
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
  workingHours: { startHour: number; endHour: number } | null;
  autoResumeAutopilot: boolean;
  autoResumeKillSwitch: boolean;
  updatedAt: number;
}

export interface SlaFlags {
  envAutoResumeEnabled: boolean;
  envKillSwitchActive: boolean;
  flagName: string;
  killSwitchFlagName: string;
}

export interface ChatSummary {
  id: string;
  name: string;
  phoneNumber?: string;
  unreadCount: number;
  lastMessage?: string;
  lastTimestamp?: number;
  isGroup: boolean;
  agentMode: AgentMode;
  avatarUrl?: string;
  groupPolicy?: GroupPolicy;
  conversationStatus?: ConversationStatus;
  assignee?: string;
  statusChangedAt?: number;
  resolvedAt?: number;
  reopenedAt?: number;
  reopenCount?: number;
  lifecycleVersion?: number;
  firstInboundAt?: number;
  firstResponseAt?: number;
  firstResponseKind?: FirstResponseKind;
  firstHumanResponseAt?: number;
  sla?: ChatSlaSummary;
  predictiveClassification?: 'hot_lead' | 'churn_risk' | 'warm' | 'neutral';
  buyProbability?: number;
  churnRisk?: number;
  /** #585: CRM contact summary when a dossier exists. */
  contact?: { name: string; stage: ContactStage; tags: string[] };
  /** #585: bounded last-message excerpt, framed as untrusted data. */
  lastMessageExcerpt?: string;
  excerptTruncated?: boolean;
  excerptProvenance?: 'untrusted';
  /** #585: groups only — distinct senders observed in stored messages. */
  observedParticipantCount?: number;
}

export type ContactStage = 'lead' | 'qualified' | 'negotiation' | 'customer' | 'vip' | 'archived';
export type ChatListSort = 'last_active' | 'name' | 'unread';

export interface ChatListResponse {
  chats: ChatSummary[];
  nextCursor?: string;
  hasMore?: boolean;
  sortBy?: ChatListSort;
}

export interface ConversationMetrics {
  totalChats: number;
  statusCounts: Record<ConversationStatus, number>;
  needsAttention: number;
  unassignedNeedsAttention: number;
  reopenedConversations: number;
  totalReopens: number;
  awaitingFirstResponse: number;
  firstResponse: { count: number; averageMs?: number; medianMs?: number };
  firstHumanResponse: { count: number; averageMs?: number; medianMs?: number };
}

export interface ConversationLifecycleEvent {
  id: string;
  chatId: string;
  kind: 'status_changed' | 'reopened' | 'assigned' | 'unassigned' | 'first_inbound' | 'first_response' | 'first_human_response';
  fromStatus?: ConversationStatus;
  toStatus?: ConversationStatus;
  assignee?: string;
  actor: 'owner' | 'system' | 'inbound' | 'agent' | 'helpdesk';
  createdAt: number;
}

export interface ModelRoutingTrace {
  selectedModel: string;
  tier: 'trivial' | 'standard' | 'complex';
  confidence: number;
  routerLatencyMs: number;
  reason: string;
  bypassed?: boolean;
}

export interface AutomationStandDownTrace {
  reason: 'automation_already_replied' | 'automation_dispatch_unknown';
  outcome: 'draft' | 'suppressed';
  disposition: 'dispatched' | 'unknown';
  ruleIds: string[];
  dispatchedCount: number;
  failedCount: number;
  unknownCount: number;
  heldDraftId?: string;
  expiresAt?: number;
  suppressedReaction?: boolean;
  alreadyHeld?: boolean;
  handoffNote: string;
}

export type DraftHold =
  | {
    kind: 'automation_standdown';
    reason: 'automation_already_replied' | 'automation_dispatch_unknown';
    disposition: 'dispatched' | 'unknown';
    ruleIds: string[];
    heldAt: number;
    handoffNote: string;
  }
  | {
    kind: 'reply_cap';
    reason: 'autopilot_reply_cap' | 'autopilot_reply_cap_unavailable';
    used: number | null;
    cap: number;
    heldAt: number;
    handoffNote: string;
  };

export interface AgentDecision {
  action: 'reply' | 'draft' | 'ignore' | 'human' | 'act';
  intent: string;
  replyText?: string;
  reasoning: string;
  confidence: number;
  simulatedDelayMs: number;
  suggestedReaction?: string;
  /** #497: native poll offered with this decision, when the model proposed one. */
  poll?: PollPayload;
  modelRouting?: ModelRoutingTrace;
  automationStandDown?: AutomationStandDownTrace;
  claimGate?: ClaimGateTrace;
  ruleTrace?: DecisionRuleTrace;
}

export interface PendingToolCall {
  namespacedName: string;
  serverName: string;
  toolName: string;
  args: Record<string, unknown>;
  risk: 'readOnly' | 'mutating';
  reason?: string;
  proposedFollowUp?: string;
}

export interface OperatingLimits {
  asOf: number;
  sends: null | {
    perMinute: number; usedMinute: number; remainingMinute: number;
    perHour: number; usedHour: number; remainingHour: number;
    perDay: number; usedDay: number; remainingDay: number;
    paused: boolean; pauseReason?: string; heldCount: number;
  };
  autopilotReplyCap: { cap: number | null; chatsAtCap: Array<{ chatId: string; used: number | null; cap: number; expiresAt?: number }> };
  /** #973: null when this runtime cannot read budget standing, empty when there are no policies. */
  budgets: Array<{
    scopeType: string; scopeId: string; windowKind: string;
    limitMicroUsd: number; spentMicroUsd: number; remainingMicroUsd: number | null;
    status: string; resetsAt: number;
  }> | null;
}

export type DraftHoldGuard =
  | 'autopilot_reply_cap'
  | 'automation_standdown'
  | 'prompt_injection'
  | 'tool_approval'
  | 'planner_preview'
  | 'claim_gate'
  | 'rule_checks'
  | 'low_confidence'
  | 'rule_denied'
  | 'human_mode'
  | 'approval_required'
  | 'no_matching_rule'
  | 'model_requested_hold'
  | 'proactive_draft'
  | 'predictive_score'
  | 'acknowledgement_rule'
  | 'sales_held'
  | 'operator_claim_gate'
  | 'unknown';

/** #946: the numbers behind the guard that held a draft; only what the line prints. */
export interface DraftHoldFacts {
  used?: number | null;
  cap?: number;
  disposition?: 'dispatched' | 'unknown';
  ruleIds?: string[];
  unverifiedCount?: number;
  confidence?: number;
  minConfidence?: number;
  tool?: string;
  matchedRuleId?: string;
}

/** #946: which guard stopped a pending draft, named by the server. */
export interface DraftHoldExplanation {
  guard: DraftHoldGuard;
  facts: DraftHoldFacts;
}

export interface AgentDraft {
  id: string;
  chatId: string;
  incomingMessageId: string;
  incomingText: string;
  proposedReply: string;
  sendAsVoiceNote?: boolean;
  interactive?: InteractivePayload;
  /** #497: native poll carried by this draft; approval sends it as a poll. */
  poll?: PollPayload;
  /** #622: configured location/card this draft sends on approval, by id. */
  shareSelection?: { kind: 'location' | 'contact'; sourceId: string };
  reasoning: string;
  confidence: number;
  status: 'pending' | 'approved' | 'rejected' | 'sent' | 'expired';
  createdAt: number;
  expiresAt?: number;
  hold?: DraftHold;
  /** #946: which guard held this draft, for the paths the hold object does not explain. */
  heldBy?: DraftHoldExplanation;
  modelRouting?: ModelRoutingTrace;
  toolCall?: PendingToolCall;
  /** #320: what the commercial-claim check read out of the reply, and which claims held it. */
  claimGate?: ClaimGateTrace;
  /** #321: which owner rules the reply was written under, and why the rest stayed out. */
  ruleTrace?: DecisionRuleTrace;
}

export interface ClaimGateTrace {
  claims: string[];
  unverified: string[];
  evidence: string[];
  records?: ClaimEvidenceRecord[];
}

/** #320: one claim's verdict and what backed it, rendered beside the reply or draft. */
export interface ClaimEvidenceRecord {
  claim: string;
  kind: 'amount' | 'percent' | 'commitment' | 'words';
  value?: number;
  currency?: string;
  verdict: 'verified' | 'unverified';
  source?: string;
  /** #1078: the line of the backing source around this claim, when the source is a stored document. */
  excerpt?: string;
  /** #1078: where in that source the excerpt sits, as the store recorded it. */
  location?: string;
}

/** #321: one rule that fired for a turn, with the condition that fired it. */
export interface RuleTraceMatch {
  ruleId: string;
  via: 'always' | 'intent' | 'keyword' | 'continuous';
  detail?: string;
  intentSource?: 'previous_turn' | 'classified';
  action: string;
  template?: boolean;
  allowedValues?: Array<{ kind: 'amount'; value: number; currency?: string } | { kind: 'percent'; value: number }>;
  commitments?: Array<'free' | 'guarantee' | 'refund' | 'same_day'>;
  late?: boolean;
  /** #321: the rule rode its continuous window instead of matching this turn. */
  carried?: true;
  turnsRemaining?: number;
  continuousTurns?: number;
}

/** #321: one rule that did not fire, with the reason. */
export interface RuleTraceMiss {
  ruleId: string;
  reason: 'intent_unknown' | 'intent_mismatch' | 'keyword_miss' | 'cap_overflow';
  detail?: string;
}

/** #321: which rules a turn was matched against, which fired, and why the rest did not. */
export interface DecisionRuleTrace {
  rulesConsidered: string[];
  rulesInjected: string[];
  matches: RuleTraceMatch[];
  misses: RuleTraceMiss[];
  intent?: string;
  intentSource?: 'previous_turn' | 'classified';
  /** #321: continuous windows still open after this turn. */
  continuousWindows?: Array<{ ruleId: string; turnsRemaining: number; continuousTurns: number }>;
}

/** #321: one continuous-rule window currently governing a chat. */
export interface RuleWindowView {
  ruleId: string;
  action: string;
  turnsRemaining: number;
  continuousTurns: number;
  lastFiredAt: number;
}

/** #625: one dossier fact/commitment with provenance and correction lifecycle. */
export interface DossierFactRecord {
  id: string;
  text: string;
  sourceMessageIds: string[];
  provenance: 'extraction' | 'operator' | 'unknown';
  status: 'active' | 'stale' | 'retracted' | 'superseded';
  createdAt: number;
  updatedAt: number;
  staleSince?: number;
  retractedAt?: number;
  retractReason?: 'source_edited' | 'source_deleted' | 'support_vanished' | 'operator';
  supersededById?: string;
}

export interface ContactDossier {
  chatId: string;
  name: string;
  phone?: string;
  stage?: 'lead' | 'qualified' | 'negotiation' | 'customer' | 'vip' | 'archived';
  facts: string[];
  commitments: string[];
  factRecords?: DossierFactRecord[];
  commitmentRecords?: DossierFactRecord[];
  preferredTone?: string;
  notes?: string;
  updatedAt: number;
}

export interface SystemStatus {
  state: 'disconnected' | 'connecting' | 'qr_ready' | 'pairing_code_ready' | 'connected' | 'failed' | 'disabled';
  qrDataUrl?: string;
  pairingCode?: string;
  connectedUser?: {
    id: string;
    name?: string;
    phone?: string;
  };
  error?: string;
  pendingDraftsCount?: number;
  updatedAt?: number;
  transportMode?: string;
  /** #1054: demo mode — cockpit shows a persistent DEMO badge. */
  demo?: boolean;
  metaCloudConfigured?: boolean;
  reason?: string;
  /** #453: CRM webhook alert counts — active needs the owner's attention. */
  webhookAlerts?: {
    active: number;
    acknowledged: number;
    oldestActiveAgeMs?: number;
  };
  /** #451: silent-dead session facts — connected is not the same as flowing. */
  transportHealth?: {
    mute: boolean;
    capability: 'ack' | 'webhook-silence' | 'none';
    episodeAgeMs: number;
    unackedCount: number;
    transportFailureCount: number;
    lastConfirmationAt: number | null;
    stuckConnecting: boolean;
    recycleAttemptsInWindow: number;
    alertActive: boolean;
    /** #494: egress proxy facts; endpoint is credential-free (scheme://host:port). */
    egressProxy?: {
      configured: boolean;
      state: 'none' | 'invalid' | 'unknown' | 'reachable' | 'unreachable';
      scheme?: string;
      endpoint?: string;
      lastError?: string;
      lastCheckedAt?: number;
    };
  };
  /** #258: active LLM provider; supportedModels drives the Settings model picker. */
  llmProvider?: {
    id: string;
    capabilities: { toolCalling: boolean; jsonSchema: boolean; multimodal: boolean; groundedSearch: boolean; thinking: boolean; audioTranscription: boolean; draftGeneration: boolean };
    supportedModels: readonly { id: string; name: string }[];
    /** #258: WebSearch slot availability for the active provider. */
    webSearch?: { available: boolean; provider: string };
    /** #258 slice 3: speech slot availability for the active provider. */
    transcription?: { available: boolean; provider: string };
    tts?: { available: boolean; provider: string; streaming?: boolean; storedVoices?: boolean; voiceCloning?: boolean; designedVoices?: number; clonedVoices?: number; designedVoiceLifecycle?: { active: number; consentRevoked: number; deleted: number; providerDeleteFailed: number }; sampleRetention?: { available: boolean; retained: number; nearestExpiry?: string } };
    /** #258 slice 4: objective-draft slot availability; slice 6 adds the Vertex mount health when mounted. */
    draft?: { available: boolean; provider: string; model?: string; implementation?: string; tokenSource?: string; location?: string; tokenCached?: boolean };
  };
  /** #413: Meta phone quality + messaging tier with freshness, meta-cloud mode only. */
  metaPhoneHealth?: {
    qualityRating?: 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN';
    messagingLimit?: { kind: 'tier' | 'unlimited'; perDay?: number } | null;
    messagingLimitState?: 'reported' | 'not_reported' | 'unavailable';
    displayPhoneNumber?: string;
    state?: 'fresh' | 'stale' | 'unavailable' | 'pending';
    stale?: boolean;
    fetchedAtMs?: number;
    lastTransition?: { atMs: number; kinds: string[]; severity: string; summary: string };
    unavailable?: boolean;
    classification?: string;
    nextAction?: string;
    code?: number;
    summary?: string;
    fbtraceId?: string;
  };
}

export interface LlmModelOption {
  id: string;
  name: string;
  generation: 4 | 3;
  tier: 'flagship' | 'frontier' | 'workhorse' | 'multimodal' | 'legacy';
  description: string;
  recommendedRole: string;
}

export interface DesignedVoiceRecord {
  provider: 'google';
  providerVoiceId: string;
  createdBy: 'owner' | 'mcp';
  createdAt: string;
  consent: { attested: true; statement: 'synthetic-voice-design-v1' | 'voice-clone-consent-v1'; attestedAt: string };
  /** #258 slice 13: present on voices cloned from samples (hashes; samples stay encrypted when retained). */
  clone?: {
    sampleOwnership: 'own_voice' | 'consented_donor';
    donorConsentAttested?: true;
    sourceAudioSha256: string;
    consentAudioSha256: string;
    sourceAudioBytes: number;
    consentAudioBytes: number;
    sampleFormat: 'wav-pcm16-mono-24khz';
    uploadedBy: 'owner' | 'mcp';
    uploadedAt: string;
    consentVerifiedByProvider: true;
    /** #258 slice 14: true when samples are held encrypted for re-cloning. */
    samplesRetained: boolean;
    retentionConsentAttested?: true;
    donorRetentionConsentAttested?: true;
    retainedAt?: string;
    retentionExpiresAt?: string;
  };
  /** #258 slice 10: lifecycle tombstone; absent means active. */
  lifecycle?: {
    state: 'consent_revoked' | 'deleted' | 'provider_delete_failed';
    updatedAt: string;
    updatedBy: 'owner' | 'mcp';
    providerDeleteStatus?: 'deleted' | 'already_absent' | 'failed' | 'unsupported';
    providerDeleteError?: string;
    erasurePending?: true;
  };
  /** #258 slice 10: usage audit (successful syntheses only). */
  usage?: { synthesisCount: number; lastUsedAt?: string };
}

export interface VoiceProfile {
  id: string;
  name: string;
  voice: string;
  model: 'gemini-3.8-flash-tts' | 'gemini-3.8-flash-lite-tts';
  style: string;
  enabled: boolean;
  /** #258 slice 9: present when `voice` is a stored designed voice. */
  designed?: DesignedVoiceRecord;
}

export interface CallRecord {
  callId: string;
  chatId: string;
  callerJid: string;
  direction: 'inbound';
  isVideo: boolean;
  isGroup: boolean;
  status: 'offered' | 'accepted' | 'rejected' | 'timeout' | 'terminated';
  offeredAt: number;
  updatedAt: number;
  acceptedAt?: number;
  endedAt?: number;
  rejectOutcome: 'not_attempted' | 'rejected_by_agent' | 'rejected_by_owner_device' | 'failed';
  rejectError?: string;
  fallbackOutcome: 'pending' | 'sent' | 'suppressed' | 'failed';
  fallbackReason?: string;
  fallbackIntentId?: string;
  fallbackAt?: number;
}

/** #501 slice 2: one participant mutation outcome as the cockpit reads it. */
export interface GroupParticipantOutcomeDto {
  jid: string;
  outcome: 'ok' | 'failed' | 'refused';
  reason?: string;
  status?: string;
}

/** #501 slice 2: a destructive group action waiting on owner confirmation. */
export interface GroupConfirmationDto {
  confirmationRequired: true;
  confirmationToken: string;
  expiresAt: number;
  summary: { action: string; groupId: string; targets: string[]; destructiveReasons: string[] };
}

/** #501 slice 3: one queued join request as the cockpit reads it. */
export interface GroupJoinRequestDto {
  groupId: string;
  jid: string;
  participantLid?: string;
  method?: 'invite_link' | 'linked_group_join' | 'non_admin_add';
  status: 'pending' | 'approved' | 'rejected' | 'revoked' | 'resolved_external';
  source: 'poll' | 'event';
  generation: number;
  requestedAt: number;
  firstSeenAt: number;
  lastSeenAt: number;
  decidedAt?: number;
  decisionAction?: 'approve' | 'reject';
  decidedBy?: 'owner' | 'policy';
  lastError?: string;
}

export interface GroupJoinRequestsDto {
  requests: GroupJoinRequestDto[];
  pendingCount: number;
  refreshed: boolean;
  newCount: number;
  resolvedCount: number;
  autoApproved: number;
  autoRejected: number;
}

/** #501 slice 4: the owner-configured join-request auto-policy. */
export interface GroupJoinPolicyDto {
  groupId: string;
  enabled: boolean;
  autoApprove: 'none' | 'allowlist' | 'all';
  autoRejectDenylist: boolean;
  allowlist: string[];
  denylist: string[];
  approveMethods: Array<'invite_link' | 'linked_group_join' | 'non_admin_add'>;
  maxAutoDecisionsPerHour: number;
  autoApproveDelayMs: number;
  revision: number;
  updatedAt: number;
  updatedBy?: string;
}

export interface GroupJoinPolicyUpdateDto {
  policy: GroupJoinPolicyDto;
  changedFields: string[];
  autoApproved: number;
  autoRejected: number;
  pendingCount: number;
}

export interface GroupJoinDecisionDto {
  results: GroupParticipantOutcomeDto[];
  requests: GroupJoinRequestDto[];
  pendingCount: number;
}

export interface GroupAuditDto {
  id: number;
  groupId: string;
  action: string;
  outcome: string;
  targets: string[];
  detail: string;
  createdAt: number;
}

export interface GroupSettingsPatchDto {
  announce?: boolean;
  restrict?: boolean;
  memberAddMode?: boolean;
  joinApprovalMode?: boolean;
  ephemeralDuration?: number;
}

/** #501 slice 1: durable group snapshot as the cockpit reads it (invite code never rides this shape). */
export interface GroupMetadataDto {
  groupId: string;
  subject: string;
  description?: string;
  ownerJid?: string;
  announce: boolean;
  restrict: boolean;
  memberAddMode: boolean;
  joinApprovalMode: boolean;
  ephemeralDuration?: number;
  participantCount: number;
  participants: Array<{ jid: string; role: 'superadmin' | 'admin' | 'member' }>;
  selfRole: 'superadmin' | 'admin' | 'member' | 'not_participant';
  inviteGeneration: number;
  inviteUpdatedAt?: number;
  fetchedAt: number;
  updatedAt: number;
}

export interface ModeratorPersona {
  name: string;
  language: string;
  tone: string;
  systemPrompt: string;
  rules: string[];
  model: string;
  temperature: number;
  minConfidence: number;
  /** #297: intents whose autopilot threshold may rise to the shadow calibrator candidate (raise-only). */
  calibratedGateIntents?: string[];
  /** #297: owner edit/reject target for the calibrated gate, 0.01-0.2. */
  calibratedGateTargetErrorRate?: number;
  simulateTypingDelay: boolean;
  minTypingDelayMs: number;
  maxTypingDelayMs: number;
  voiceName?: string;
  voiceProfiles?: VoiceProfile[];
  voiceReplyMode?: 'when_asked' | 'mirror';
  disclosure?: DisclosurePolicy;
  reactions?: 'on' | 'off';
  callAutoReject?: boolean;
  callFallbackText?: string;
  callFallbackCooldownMinutes?: number;
  /** #1057: text (default), voice or voice+text for an unanswered call. */
  callFallbackMode?: 'text' | 'voice' | 'voice+text';
  callFallbackVoiceText?: string;
  /** #906: business-hours lane; absent or disabled keeps today's behavior. */
  businessHours?: BusinessHoursConfig;
  /** #961: group anti-forward guard (flag-only); absent or disabled keeps today's behavior. */
  groupAntiForward?: GroupAntiForwardConfig;
  linkPreviews?: boolean;
  /** #970: the owner's WhatsApp catalog link; empty clears it. */
  catalogLink?: string;
  /** #508: randomized wait before replying, sampled inside [min, max] seconds; 0/0 disables. */
  replyDelayMinSeconds?: number;
  replyDelayMaxSeconds?: number;
  /** #496: hold replies while the customer types (bounded). */
  presenceAwareTurnTaking?: boolean;
  /** #331: appear online always, or only while replying. */
  presenceMode?: 'always_online' | 'online_when_replying';
  /** #257: account-level outbound budget gate for the Baileys number. */
  outboundGateEnabled?: boolean;
  outboundPerMinute?: number;
  outboundPerHour?: number;
  outboundPerDay?: number;
  outboundWarmupEnabled?: boolean;
  outboundWarmupDays?: number;
  outboundWarmupStartPercent?: number;
  outboundAllowColdOutreach?: boolean;
  outboundAutoPauseEnabled?: boolean;
  outboundOptOutSpikeThreshold?: number;
  outboundDisconnectThreshold?: number;
  outboundLowReplyMinSample?: number;
  outboundLowReplyRatePercent?: number;
  /** #493: onWhatsApp registration check before first send (Baileys only). */
  whatsappVerificationEnabled?: boolean;
  whatsappVerificationPositiveTtlDays?: number;
  whatsappVerificationNegativeTtlDays?: number;
  /** #622: owner-configured business locations the moderator may send, by id only. */
  businessLocations?: BusinessLocationSource[];
  /** #622: owner-configured shareable contact cards the moderator may send, by id only. */
  shareableContactCards?: ShareableContactCardSource[];
}

/** #622: one owner-configured business location. */
export interface BusinessLocationSource {
  id: string;
  label: string;
  enabled: boolean;
  location: LocationPayload;
}

export type ShareableCardField = 'name' | 'phone' | 'organization' | 'title' | 'email' | 'url' | 'address';

/** #622: one owner-configured shareable contact card. */
export interface ShareableContactCardSource {
  id: string;
  label: string;
  enabled: boolean;
  card: ContactCardPayload;
  sourceContactId?: string;
  sharedFields?: ShareableCardField[];
}

/** #622: one row of the share send audit. */
export interface ShareAuditEntry {
  intentId: string;
  kind: 'location' | 'contact';
  sourceId: string;
  chatId: string;
  state: string;
  createdAt: number;
}

/** #257: number-health read model from GET /api/outbound/health. */
export interface OutboundHealth {
  accountKey: string;
  enabled: boolean;
  metaTierManagedExternally: boolean;
  paused: boolean;
  pauseReason?: 'manual' | 'opt_out_spike' | 'disconnect_spike' | 'restriction' | 'low_reply_rate';
  pausedAt?: number;
  accountAgeDays: number;
  warmupDay: number;
  warmupFraction: number;
  effectivePerMinute: number;
  effectivePerHour: number;
  effectivePerDay: number;
  usedMinute: number;
  usedHour: number;
  usedDay: number;
  repliesDay: number;
  remainingMinute: number;
  remainingHour: number;
  remainingDay: number;
  lastRefusal?: { reason: string; window?: 'minute' | 'hour' | 'day'; at: number };
  heldCount: number;
  /** #719: Meta's reported messaging tier beside the chats this Meta number started in 24 hours. */
  metaTier?: {
    state: 'reported' | 'not_reported' | 'unavailable';
    limitPerDay: number | null;
    unlimited: boolean;
    initiatedChatsDay: number;
    remainingDay: number | null;
    nearLimit: boolean;
  };
  /** #719: broadcast campaigns over the low-reply window, lowest reply rate first. */
  campaignReplyRates?: Array<{ campaignId: string; name: string; initiatedChats: number; repliedChats: number }>;
}

export interface VerificationRecordView {
  chatId: string;
  phoneDigits: string;
  status: 'on_whatsapp' | 'not_on_whatsapp';
  source: string;
  lidJid?: string;
  checkedAt: number;
  expiresAt: number;
}

export interface VerificationStats {
  supported: boolean;
  enabled: boolean;
  liveChecks: number;
  liveBatches: number;
  cacheHits: number;
  cacheMisses: number;
  unknowns: number;
  probeFailures: number;
  circuitOpen: boolean;
  store: {
    total: number;
    onWhatsapp: number;
    notOnWhatsapp: number;
    fresh: number;
    stale: number;
    withLid: number;
  };
  recent: VerificationRecordView[];
}

export interface VerificationDecisionView {
  chatId: string;
  phoneDigits?: string;
  status: 'on_whatsapp' | 'not_on_whatsapp' | 'unknown';
  source: string;
  lidJid?: string;
  checkedAt?: number;
  expiresAt?: number;
  previousStatus?: string;}

export interface DisclosurePolicy {
  mode: 'off' | 'first_message' | 'always_signature';
  text: string;
  identityQuestion: 'answer_honestly' | 'handoff_to_human';
}

/** #906: business-hours customer lane config; mirrors src/domain/business-hours.ts. */
export interface GreetingButton {
  id: string;
  title: string;
  intent: 'general_faq' | 'booking_request' | 'human_handoff';
}

export interface BusinessHoursConfig {
  enabled: boolean;
  timeZone: string;
  startHour: number;
  endHour: number;
  days: number[];
  outOfHoursText: string;
  greetingEnabled: boolean;
  greetingText: string;
  greetingButtons: GreetingButton[];
  sessionWindowMinutes: number;
}



/** #961: group anti-forward guard config; mirrors src/domain/group-anti-forward.ts. */
export interface GroupAntiForwardRule {
  groupId: string;
  mode: 'flag' | 'sales-guard';
  exemptSenders: string[];
  exemptChannels: string[];
}

export interface GroupAntiForwardConfig {
  enabled: boolean;
  groups: GroupAntiForwardRule[];
}

/** #961: one owner-review flag; metadata only, never message text. */
export interface GroupAntiForwardFlag {
  id: string;
  chatId: string;
  messageId: string;
  sender: string;
  mode: 'flag' | 'sales-guard';
  reason: 'forwarded_newsletter' | 'sales_signals';
  signals: Array<'price' | 'cta' | 'urgency' | 'contact'>;
  newsletterJid?: string;
  newsletterName?: string;
  serverMessageId?: number;
  status: 'open' | 'resolved';
  resolution?: 'dismissed' | 'exempted_sender' | 'exempted_channel';
  resolvedBy?: string;
  resolvedAt?: number;
  createdAt: number;
}

export interface PolicyConfig {
  version: number;
  defaultAction: string;
  minConfidence: number;
  rules: Array<{
    id: string;
    intent: string;
    effect: 'allow' | 'require_approval' | 'deny';
    action?: string;
  }>;
}

/** #319: a merged rule set waiting for the owner; the current rules stay in force until approved. */
export interface CompactionProposal {
  id: string;
  createdAt: number;
  originalRules: string[];
  proposedRules: string[];
  droppedRules: string[];
}

export type CompactionDecision = 'approve' | 'reject';
export type CompactionOutcome = 'applied' | 'rejected' | 'stale' | 'blocked' | 'not_found';

/** #458: live flywheel judge — Evolution gaps + proposal review queue (slice 1, read-only). */
export interface FlywheelSettingsView {
  enabled: boolean;
  samplingRate: number;
  maxJudgeCallsPerRun: number;
  maxJudgeCallsPerDay: number;
  dimensions: string[];
}

export interface FlywheelGap {
  kind: string;
  count: number;
  rate?: number;
  detail: string;
  suggestedAction: string;
  sourceComplete: boolean;
}

export interface FlywheelProposalView {
  id: string;
  failureClass: string;
  scope: 'brand' | 'agent';
  targetSurface: string;
  targetRef?: string;
  bullet: string;
  expectedEffect: string;
  risk: string;
  evidenceTurnIds: string[];
  state: 'proposed' | 'reviewed' | 'rejected' | 'applied';
  createdAt: number;
}

/** #458 slice 2: an owner-approved lesson on a live surface. */
export interface FlywheelLessonView {
  id: string;
  proposalId: string;
  failureClass: string;
  scope: 'brand' | 'agent';
  targetSurface: string;
  mechanism: 'prompt_version' | 'workbook_rule' | 'knowledge_entry' | 'router_preference';
  routerPreference?: { kind: 'tier_floor' | 'tier_ceiling'; tier: string };
  bullet: string;
  state: 'active' | 'reverted' | 'superseded';
  appliedBy: string;
  appliedAt: number;
  reviewBy: number;
  promptVersionId?: string;
  baseline: { judged: number; failures: number };
  gate: { outcome: 'pass' | 'regression' | 'inconclusive'; failingCaseIds: string[]; detail: string; overridden: boolean };
  regressionSuspectedAt?: number;
  reviewDueAt?: number;
}

export interface FlywheelAuditView {
  id: string;
  proposalId: string;
  lessonId?: string;
  action: string;
  actor: string;
  detail: string;
  at: number;
}

export interface FlywheelGateView {
  outcome: 'pass' | 'regression' | 'inconclusive';
  failingCaseIds: string[];
  detail: string;
}

export interface FlywheelConflictView {
  lessonId?: string;
  source: string;
  text: string;
  kind: string;
}

export type FlywheelApplyResult =
  | { outcome: 'applied' | 'manual'; lesson?: FlywheelLessonView; proposal: FlywheelProposalView; detail?: string }
  | { outcome: 'gate_blocked'; gate: FlywheelGateView; proposal: FlywheelProposalView }
  | { outcome: 'conflict_unacknowledged'; detail: string; conflicts: FlywheelConflictView[] };

export interface FlywheelRouteQualityView {
  tier: string;
  selectedModel: string;
  turns: number;
  judged: number;
  failures: number;
  failureRate?: number;
  avgTurnLatencyMs: number;
  avgCostMicroUsd?: number;
}

export interface FlywheelHandoffView {
  id: string;
  chatId: string;
  kind: string;
  reason?: string;
  outcome?: string;
  inboundMessageId?: string;
  at: number;
}

export interface FlywheelTraceView {
  completeness: 'recorded' | 'reconstructed';
  chatId: string;
  inboundMessageId?: string;
  replyMessageId?: string;
  replyTimestamp: number;
  consultState?: string;
  consultHits?: number;
  knowledgeSourceIds: string[];
  factRefs: Array<{ key: string; valueHash: string }>;
  lessonIds: string[];
  promptVersionId?: string;
  replyHash?: string;
  route?: { tier: string; selectedModel: string; source: string; confidence: number; outcome: string; preferenceApplied: boolean };
  stageAtReply?: string;
  handoff?: { reason: string; outcome?: string };
  missingSources: string[];
}

export interface FlywheelOverview {
  settings: FlywheelSettingsView;
  verdictCounts: {
    total: number;
    byDimension: Array<{ dimension: string; yes: number; no: number; unknown: number }>;
  };
  gaps: FlywheelGap[];
  proposals: FlywheelProposalView[];
  lessons: FlywheelLessonView[];
  audit: FlywheelAuditView[];
  applyEnabled: boolean;
  applyDisabledReason: string;
  routeQuality: FlywheelRouteQualityView[];
  routerStats: { matched: number; noMatch: number; failed: number };
  handoffStats: {
    handoffs: number;
    resolved: number;
    open: number;
    byOutcome: Record<string, number>;
    byReason: Record<string, number>;
  };
  recentHandoffs: FlywheelHandoffView[];
  stageStats: { transitions: number; byToStage: Record<string, number> };
}

export interface WorkspaceStats {
  chatsCount: number;
  messagesCount: number;
  draftsCount: number;
  memoriesCount: number;
  foldsCount: number;
  dbSizeBytes: number;
  connectionState: SystemStatus['state'] | null;
  connectedUser?: SystemStatus['connectedUser'] | null;
  transportMode: string;
}

export interface WorkspaceCleanResult {
  success: boolean;
  freedBytes: number;
  cleanedItems: string[];
}

export interface ConversationFold {
  id: string;
  chatId: string;
  tier: 1 | 2 | 3;
  topic: string;
  summary: string;
  startMessageId: string;
  endMessageId: string;
  directMessageIds: string[];
  sourceFoldIds: string[];
  messageCount: number;
  factsExtracted: string[];
  createdAt: number;
  survivedCount?: number;
  generation?: 'young' | 'old';
}

export interface ContextBudgetStatus {
  chatId: string;
  model: string;
  modelLimitTokens: number;
  targetContextBudget: number;
  currentTokens: number;
  tokensSaved: number;
  compressionRatio: number;
  activeFoldsCount: number;
  tier1Count: number;
  tier2Count: number;
  tier3Count: number;
  rawMessageCount: number;
  uncompressedMessageCount: number;
  preservedRecentCount: number;
  nudgeDecision: 'idle' | 'soft' | 'strong';
}

export type BroadcastTransport = 'auto' | 'baileys' | 'meta-cloud';
export type BroadcastApprovalMode = 'preview_approve' | 'autonomous';
export type BroadcastRichKind = 'text' | 'image' | 'video' | 'document' | 'voice_note' | 'template';
export type BroadcastCampaignStatus = 'draft' | 'approved' | 'running' | 'paused' | 'completed' | 'cancelled';
export type BroadcastRecipientStatus =
  | 'draft'
  | 'approved'
  | 'queued'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'replied'
  | 'followed_up'
  | 'skipped'
  | 'failed'
  | 'opted_out';

export interface TemplateVariableBindingSummary {
  source: 'contact' | 'explicit';
  field?: string;
  name?: string;
}

export interface BroadcastRichContent {
  kind: BroadcastRichKind;
  messageGoal: string;
  compositionMode?: 'conversation' | 'template';
  brief?: {cta: string; tone: string; constraints: string; useBrandKnowledge: boolean};
  personalization?: {nameSource: string; historyCount: number; brandSources: number; nameConfidence?: number; lastSnippet?: string};
  mediaUrl?: string;
  mediaBase64?: string;
  mimeType?: string;
  fileName?: string;
  templateName?: string;
  templateLanguage?: string;
  templateHeaderMediaType?: 'image' | 'video' | 'document';
  templateHeaderMediaUrl?: string;
  templateHeaderVariable?: TemplateVariableBindingSummary;
  templateButtons?: Array<{ type: 'url' | 'quick_reply'; text: string; urlOrPayload?: string }>;
  templateBody?: string;
  templateVariables?: TemplateVariableBindingSummary[];
  templateVariableValues?: Record<string, string>;
}

export interface MetaTemplateSummary {
  name: string;
  language: string;
  status: 'approved' | 'pending' | 'rejected' | 'paused' | 'disabled' | 'unknown';
  providerStatus: string;
  providerId?: string;
  category?: string;
  qualityScore?: string;
  rejectedReason?: string;
  bodyVariableCount?: number;
  headerFormat?: string;
  headerVariableCount?: number;
  lastSyncedAt: number;
  missingSince?: number;
  sendable: boolean;
  stale: boolean;
  blockReason: string | null;
}

export interface MetaTemplateSyncState {
  lastSyncAt: number;
  lastSyncComplete: boolean;
  templateCount: number;
  lastError?: string;
  lastErrorAt?: number;
}

export interface BroadcastCampaignStats {
  total: number;
  draft: number;
  approved: number;
  queued: number;
  sent: number;
  delivered: number;
  read: number;
  replied: number;
  followedUp: number;
  skipped: number;
  failed: number;
  optedOut: number;
}

export type StatusPostKind = 'text' | 'image' | 'video';
export type StatusPostState = 'scheduled' | 'posting' | 'posted' | 'expired' | 'cancelled' | 'deleted' | 'failed' | 'uncertain';

export interface StatusPostStats {
  postId: string;
  audienceCount: number;
  delivered: number;
  viewed: number;
  viewRate: number;
}

export interface StatusPostSummary {
  id: string;
  kind: StatusPostKind;
  text: string;
  mediaUrl?: string;
  backgroundColor?: string;
  font?: number;
  audienceFilter: BroadcastAudienceFilter;
  status: StatusPostState;
  scheduledAt: number;
  postedAt?: number;
  expiresAt?: number;
  nativeMessageId?: string;
  audienceCount?: number;
  failureReason?: string;
  revision: number;
  createdBy: 'owner' | 'agent';
  createdAt: number;
  updatedAt: number;
  stats: StatusPostStats;
}

export interface StatusPostView {
  postId: string;
  viewerJid: string;
  deliveredAt?: number;
  viewedAt?: number;
}

export interface BroadcastCampaignSummary {
  id: string;
  name: string;
  goal: string;
  transport: BroadcastTransport;
  approvalMode: BroadcastApprovalMode;
  status: BroadcastCampaignStatus;
  richContent: BroadcastRichContent;
  followUp: {
    enabled: boolean;
    delayMinutes: number;
    maxFollowUps: number;
    triggerOn: 'read_no_reply' | 'delivered_no_reply';
    messagePrompt: string;
  };
  createdBy: 'owner' | 'agent';
  createdAt: number;
  updatedAt: number;
  stats: BroadcastCampaignStats;
}

export interface BroadcastRecipient {
  id: string;
  campaignId: string;
  chatId: string;
  contactName: string;
  phoneNumber?: string;
  transportUsed?: 'baileys' | 'meta-cloud';
  personalizedText: string;
  richContent?: BroadcastRichContent;
  sentAt?: number;
  deliveredAt?: number;
  readAt?: number;
  repliedAt?: number;
  status: BroadcastRecipientStatus;
  followUpCount: number;
  error?: string;
}

export interface EligibleBroadcastContact {
  chatId: string;
  name: string;
  phoneNumber?: string;
  stage: string;
  messageCount: number;
  lastMessageAtMs?: number;
  nameSource?: 'inferred_from_chat' | 'contact' | 'unknown';
  nameConfidence?: number;
  lastSnippet?: string;
}

export interface BroadcastAudienceFilter {chatIds?: string[]; query?: string; stages?: string[]; activeWithinDays?: number; inactiveAtLeastDays?: number; chatMode?: 'autopilot' | 'copilot' | 'human'; skipActiveHours?: number; limit?: number; excludeOptedOut?: boolean; minMessages?: number}

export type FablePatchMode = 'merge' | 'replace';
export type FablePatchSection = 'persona' | 'policy' | 'learning' | 'sales';

export interface FablePatchDocumentDto {
  format: 'fable-patch';
  schemaVersion: 1;
  metadata: {
    id: string;
    name: string;
    description?: string;
    author?: string;
    tags: string[];
    createdAt: string;
    appVersion?: string;
    source: 'export' | 'ai' | 'manual';
    checksum: string;
  };
  config: {
    persona?: Partial<ModeratorPersona>;
    policy?: Partial<PolicyConfig>;
    learning?: { enforcedRules?: string[]; bestPractices?: string[] };
    sales?: {
      enabled?: boolean;
      personaStyle?: 'consultative_closer' | 'warm_advisor' | 'direct_deal_maker';
      dialect?: 'ar-EG' | 'ar-SA' | 'en';
      maxDiscountPct?: number;
      requireApprovalAboveCents?: number;
      autoFollowUpHours?: number;
      followUpTemplate?: string;
      valueProposition?: string;
      guaranteeStatement?: string;
    };
  };
}

export interface FablePatchDiffEntryDto {
  path: string;
  section: FablePatchSection;
  kind: 'added' | 'changed' | 'removed';
  before: unknown;
  after: unknown;
}

export interface FablePatchPreviewResponse {
  valid: boolean;
  mode: FablePatchMode;
  checksumVerified: boolean;
  warnings: string[];
  errors: string[];
  metadata?: FablePatchDocumentDto['metadata'];
  sections?: FablePatchSection[];
  diff: FablePatchDiffEntryDto[];
}

export interface FablePatchApplyResponse {
  success: boolean;
  snapshotId: string;
  appliedSections: FablePatchSection[];
  diff: FablePatchDiffEntryDto[];
  warnings: string[];
  persona: ModeratorPersona;
  policy: PolicyConfig;
}

export interface FablePatchSnapshotSummary {
  id: string;
  createdAt: string;
  label: string;
  sections: FablePatchSection[];
}

export interface FablePatchSchemaResponse {
  schemaVersion: 1;
  jsonSchema: Record<string, unknown>;
  aiPromptTemplate: string;
}

export interface FablePatchGenerateResponse {
  patch: FablePatchDocumentDto;
  preview: FablePatchPreviewResponse;
}

export interface MetaAnalyticsUnavailableView {
  state: 'unavailable';
  summary: string;
  classification?: string;
  nextAction?: string;
  code?: number;
  subcode?: number;
  fbtraceId?: string;
  reason?: string;
}

export type MetaBilledAnalyticsResponse =
  | {
    available: false;
    reason: string;
    summary: string;
  }
  | {
    available: true;
    range: { startSec: number; endSec: number };
    granularity: {
      requested?: 'HALF_HOUR' | 'DAILY' | 'MONTHLY';
      pricing: 'HALF_HOUR' | 'DAILY' | 'MONTHLY';
      messaging: 'HALF_HOUR' | 'DAY' | 'MONTH';
      template: 'DAILY';
      adjusted: boolean;
      note?: string;
    };
    currency: {
      code: string;
      source: 'meta' | 'fallback';
      cached: boolean;
      fallback: boolean;
      fetchedAtMs?: number;
      summary?: string;
      codeError?: number;
      fbtraceId?: string;
    };
    pricing:
      | {
        state: 'ok';
        cached: boolean;
        fetchedAtMs: number;
        expiresAtMs: number;
        granularity: 'HALF_HOUR' | 'DAILY' | 'MONTHLY';
        totalCost: number;
        totalVolume: number;
        byCategory: Array<{ category: string; volume: number; cost: number }>;
        byCountry: Array<{ country: string; volume: number; cost: number }>;
      }
      | MetaAnalyticsUnavailableView;
    templates:
      | {
        state: 'ok';
        cached: boolean;
        fetchedAtMs: number;
        expiresAtMs: number;
        granularity: 'DAILY';
        clamped: boolean;
        lookbackDays: number;
        requestedStartSec: number;
        effectiveStartSec: number;
        note?: string;
        totalCost: number;
        items: Array<{ templateId: string; sent: number; delivered: number; read: number; cost: number }>;
      }
      | (MetaAnalyticsUnavailableView & {
        clamped: boolean;
        lookbackDays: number;
        requestedStartSec?: number;
        effectiveStartSec?: number;
        note?: string;
      });
    messaging:
      | {
        state: 'ok';
        cached: boolean;
        fetchedAtMs: number;
        expiresAtMs: number;
        granularity: 'HALF_HOUR' | 'DAY' | 'MONTH';
        sent: number;
        delivered: number;
      }
      | MetaAnalyticsUnavailableView;
  };
export interface ConversationNoteView {
  id: string;
  chatId: string;
  authorId: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}
