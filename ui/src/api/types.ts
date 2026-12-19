import type { NativeChoiceReceipt } from '../../../src/domain/interactive-message';
import type { PollPayload, PollResults, PollSnapshot } from '../../../src/domain/poll-message';

export type { PollPayload, PollResults, PollSnapshot };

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

export interface ChatMessage {
  id: string;
  chatId: string;
  sender: string;
  senderName?: string;
  text: string;
  timestamp: number;
  isFromMe: boolean;
  type: 'text' | 'audio' | 'image' | 'video' | 'document' | 'other' | 'call' | 'poll';
  mediaUrl?: string;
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
  interactiveSelection?: InteractiveSelection;
  nativeChoice?: NativeChoiceReceipt;
  /** #497: live native-poll snapshot rendered as tally rows in the thread. */
  poll?: PollSnapshot;
  /** #321: on an outbound reply, the rule trace of the turn that produced it. */
  ruleTrace?: DecisionRuleTrace;
}

/** #419: conversation lifecycle status, independent of agentMode. */
export type ConversationStatus = 'open' | 'pending' | 'resolved';
export type FirstResponseKind = 'human' | 'agent' | 'unknown';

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
  actor: 'owner' | 'system' | 'inbound' | 'agent';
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
  reasoning: string;
  confidence: number;
  status: 'pending' | 'approved' | 'rejected' | 'sent' | 'expired';
  createdAt: number;
  expiresAt?: number;
  hold?: DraftHold;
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
}

/** #321: one rule that fired for a turn, with the condition that fired it. */
export interface RuleTraceMatch {
  ruleId: string;
  via: 'always' | 'intent' | 'keyword';
  detail?: string;
  intentSource?: 'previous_turn' | 'classified';
  action: string;
  template?: boolean;
  allowedValues?: Array<{ kind: 'amount'; value: number; currency?: string } | { kind: 'percent'; value: number }>;
  late?: boolean;
}

/** #321: one rule that did not fire, with the reason. */
export interface RuleTraceMiss {
  ruleId: string;
  reason: 'intent_unknown' | 'intent_mismatch' | 'keyword_miss';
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
}

export interface ContactDossier {
  chatId: string;
  name: string;
  phone?: string;
  stage?: 'lead' | 'qualified' | 'negotiation' | 'customer' | 'vip' | 'archived';
  facts: string[];
  commitments: string[];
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

export interface GeminiModelOption {
  id: string;
  name: string;
  generation: 4 | 3;
  tier: 'flagship' | 'frontier' | 'workhorse' | 'multimodal' | 'legacy';
  description: string;
  recommendedRole: string;
}

export const SUPPORTED_GEMINI_MODELS: readonly GeminiModelOption[] = [
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    generation: 4,
    tier: 'flagship',
    description: 'Flagship frontier model for deep reasoning, complex logic, and architecture',
    recommendedRole: 'Deep reasoning, complex dispute resolution, advanced logic'
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    generation: 4,
    tier: 'frontier',
    description: 'Balanced frontier workhorse for software engineering and conversation moderation',
    recommendedRole: 'Primary agent persona, complex inquiries, long conversation context'
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    generation: 4,
    tier: 'workhorse',
    description: 'High-speed execution model built for rapid agentic workflows and everyday tasks',
    recommendedRole: 'Fast agent turns, standard inquiries, high-throughput routing'
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    generation: 4,
    tier: 'multimodal',
    description: 'Low-latency multimodal execution engine for fast vision and audio processing',
    recommendedRole: 'Multimodal analysis, audio transcription, image inspection'
  },
  {
    id: 'gemini-4-flash',
    name: 'Gemini 4 Flash',
    generation: 4,
    tier: 'workhorse',
    description: 'Fast, responsive execution tier for high-frequency conversation turns',
    recommendedRole: 'General fast execution'
  },
  {
    id: 'gemini-4-pro',
    name: 'Gemini 4 Pro',
    generation: 4,
    tier: 'frontier',
    description: 'Advanced frontier model for complex reasoning and enterprise workloads',
    recommendedRole: 'Enterprise reasoning & compliance'
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    generation: 3,
    tier: 'legacy',
    description: 'Fast standard model from previous generation',
    recommendedRole: 'Legacy fallback & high-speed backup'
  },
  {
    id: 'gemini-3.1-pro',
    name: 'Gemini 3.1 Pro',
    generation: 3,
    tier: 'legacy',
    description: 'Capable reasoning model from previous generation',
    recommendedRole: 'Legacy reasoning backup'
  }
];

export interface VoiceProfile {
  id: string;
  name: string;
  voice: string;
  model: 'gemini-3.8-flash-tts' | 'gemini-3.8-flash-lite-tts';
  style: string;
  enabled: boolean;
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

export interface ModeratorPersona {
  name: string;
  language: string;
  tone: string;
  systemPrompt: string;
  rules: string[];
  model: string;
  temperature: number;
  minConfidence: number;
  simulateTypingDelay: boolean;
  minTypingDelayMs: number;
  maxTypingDelayMs: number;
  voiceName?: string;
  voiceProfiles?: VoiceProfile[];
  disclosure?: DisclosurePolicy;
  reactions?: 'on' | 'off';
  callAutoReject?: boolean;
  callFallbackText?: string;
  callFallbackCooldownMinutes?: number;
  linkPreviews?: boolean;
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
