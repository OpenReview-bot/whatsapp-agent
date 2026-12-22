import type { InteractivePayload, InteractiveSelection, NativeChoiceReceipt } from './interactive-message';
import type { PollPayload, PollSnapshot } from './poll-message';
import type { ContactCardPayload, LiveLocationPayload, LocationPayload } from './location-contact-message';
import type { BusinessLocationSource, ShareSelection, ShareableContactCardSource } from './shareable-sources';
import type { BookingTrace } from './booking-lane';
import type { CustomerTurnState } from './customer-state';
import type { ChatListSort } from './chat-list-query';
import type { MediaAffordance, MediaDescriptorInput } from './media-descriptor';

export type { ChatListSort };
import type { DraftDecisionFeatures } from './draft-outcomes';export type AutonomyAction = 'reply' | 'draft' | 'ignore' | 'human' | 'act';
export type PolicyEffect = 'allow' | 'require_approval' | 'deny';
export type AgentMode = 'autopilot' | 'copilot' | 'human';

/**
 * #459: which published prompt versions produced a turn. The hash is the composed
 * prompt's SHA-256; the layers name the exact version each layer resolved to when
 * the turn started, so a reply can be audited back to the prompt that wrote it.
 */
export interface PromptStamp {
  hash: string;
  layers: { layer: 'platform' | 'tenant' | 'campaign'; versionId: string; version: number }[];
  /** Layers whose pointed version failed hash verification and fell back to last known-good. */
  degraded?: ('platform' | 'tenant' | 'campaign')[];
}

export interface QuotedMessageInfo {
  id: string;
  sender: string;
  senderName?: string;
  text: string;
  type?: string;
  /** #495: the quoted message was edited; `text` is the corrected text. */
  edited?: boolean;
  /** #495: the quoted message was deleted; `text` carries no content. */
  deleted?: boolean;
}

/** Historical epoch or milestone summary. Every folded source retains exact raw-message lineage. */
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

/** Dynamic Context Window and Active Context Pruning (ACP) budget status. */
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

/**
 * #580: how a stored message reached the store. `live` arrived as it
 * happened; `history` came from a WhatsApp history sync; `fetch` came from
 * an on-demand older-history request. Merging keeps the strongest claim:
 * a row seen live stays `live` even when history re-delivers it.
 */
export type MessageIngestProvenance = 'live' | 'history' | 'fetch';

export interface ChatMessage {
  id: string;
  chatId: string;
  sender: string;
  senderName?: string;
  text: string;
  timestamp: number;
  isFromMe: boolean;
  /** #580: ingest provenance; absent on rows stored before it was tracked. */
  ingestProvenance?: MessageIngestProvenance;
  type: 'text' | 'audio' | 'image' | 'video' | 'document' | 'sticker' | 'other' | 'call' | 'poll' | 'location' | 'contact' | 'live-location';
  mediaUrl?: string;
  mediaBuffer?: Buffer | Uint8Array;
  /** #504: inbound media descriptor captured with the bytes (bridge staging). */
  mediaMimeType?: string;
  mediaFileName?: string;
  /** #584: media metadata only — bytes never ride the message record. */
  mediaKind?: 'voice' | 'audio' | 'image' | 'document' | 'video' | 'sticker';
  mediaMimetype?: string;
  mediaSizeBytes?: number;
  /** Voice-note duration in seconds (parsed outbound, declared inbound). */
  durationSeconds?: number;
  waveformPresent?: boolean;
  /** Inbound PTT waveform buckets (0..100) when the transport surfaced them. */
  waveform?: number[];
  /**
   * #579: durable media descriptor captured at ingest (transport → store).
   * Persisted beside the message; bytes are fetched lazily by reference.
   */
  media?: MediaDescriptorInput;
  /** #579: descriptor metadata attached on reads; never carries retrieval material. */
  mediaAffordance?: MediaAffordance;
  transcription?: string;
  replyToId?: string;
  quotedMessage?: QuotedMessageInfo;
  /** #292: the connected number is @mentioned (group chats). */
  mentionsMe?: boolean;
  /** #292: the message replies to one of the connected number's own messages. */
  quotesMe?: boolean;
  reactions?: string[];
  status?: 'pending' | 'sent' | 'delivered' | 'read';
  /** #495: when the sender last edited this message; `text` holds the corrected text. */
  editedAt?: number;
  /** #495: how many edits were applied to this message. */
  editCount?: number;
  /** #495: when the sender deleted this message; a tombstone carries no text. */
  deletedAt?: number;
  sendIntentId?: string;
  deliveryState?: 'queued' | 'attempting' | 'uncertain' | 'failed';
  lastAttemptAt?: number;
  nativeMessageId?: string;
  /** #418: outbound interactive prompt this message carried, when it offered choices. */
  interactive?: InteractivePayload;
  /** #498: outbound location this message carried. */
  location?: LocationPayload;
  /** #498: outbound contact card this message carried. */
  contact?: ContactCardPayload;
  /** #622: every card an inbound contacts-array carried; `contact` is the first. */
  sharedContacts?: ContactCardPayload[];
  /**
   * #504: cards the inbound parser dropped (invalid or past the cap).
   * Transient ingest fact for the mirror's honesty note; not persisted.
   */
  droppedContactCards?: number;
  /** #504: live-share state on the anchor message; updates fold into it. */
  liveLocation?: LiveLocationPayload;
  /** #321: on an outbound reply, the rule trace of the turn that produced it. */
  ruleTrace?: DecisionRuleTrace;
  /** #320: on an outbound reply, the claim-gate verdict of the turn that produced it. */
  claimGate?: ClaimGateTrace;
  /** #418: inbound tap resolution, when the customer answered a prompt by tapping. */
  interactiveSelection?: InteractiveSelection;
  /** Advisory receipt from a matched native choice; it grants no action. */
  nativeChoice?: NativeChoiceReceipt;
  /** #497: live poll snapshot (question, options, tallies) for type 'poll' messages. */
  poll?: PollSnapshot;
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
  /** #292: when the assistant may speak in a group; absent on groups stored before the rule existed. */
  groupPolicy?: GroupPolicy;
  /**
   * #419: conversation lifecycle, orthogonal to agentMode. Always populated by the store;
   * optional in the type so fixtures and legacy payloads without it stay valid.
   */
  conversationStatus?: ConversationStatus;
  /** #419: 'owner' or a team-coordinator roster member id; absent when unassigned. */
  assignee?: string;
  statusChangedAt?: number;
  resolvedAt?: number;
  reopenedAt?: number;
  reopenCount?: number;
  /** #419: optimistic-concurrency guard for lifecycle transitions; bumped on every change. */
  lifecycleVersion?: number;
  /** #419: first observed live customer message time; starts reply measurement. */
  firstInboundAt?: number;
  /** #419: send time of the first confirmed delivered conversational reply after firstInboundAt. */
  firstResponseAt?: number;
  firstResponseKind?: FirstResponseKind;
  /** #419: first outbound sent by the owner (manual send or approved draft). */
  firstHumanResponseAt?: number;
}

/** #419: where a conversation sits in its handling lifecycle, independent of agentMode. */
export const CONVERSATION_STATUSES = ['open', 'pending', 'resolved'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

/**
 * #419: who produced the first response. 'human' is an owner send (manual UI send or an
 * approved copilot draft); 'agent' is an autopilot or automation send. Older data with
 * an unrecorded author may use 'unknown'; new measurements require confirmed delivery.
 */
export type FirstResponseKind = 'human' | 'agent' | 'unknown';

/**
 * #580: per-chat history coverage. `complete` means an older-history fetch
 * reached the beginning of the chat; `partial` means some history is
 * stored but older messages may exist; `unknown` means no sync has ever
 * proven how far back local history reaches.
 */
export type HistoryCoverageState = 'complete' | 'partial' | 'unknown';

export type HistoryBackfillStatus = 'idle' | 'running' | 'interrupted' | 'complete' | 'failed';

export interface HistoryBackfillProgress {
  status: HistoryBackfillStatus;
  /** The oldest stored message a resumed fetch anchors at. */
  anchorMessageId?: string;
  anchorAt?: number;
  batchesCompleted: number;
  messagesFetched: number;
  updatedAt?: number;
  lastError?: string;
}

export interface HistoryCoverage {
  chatId: string;
  oldestMessageId?: string;
  oldestMessageAt?: number;
  newestMessageAt?: number;
  messageCount: number;
  state: HistoryCoverageState;
  lastSyncAt?: number;
  lastSource?: MessageIngestProvenance;
  backfill: HistoryBackfillProgress;
}

export interface HistoryCoverageRollup {
  totalChats: number;
  chatsWithMessages: number;
  complete: number;
  partial: number;
  unknown: number;
  totalMessages: number;
  oldestCoverageAt?: number;
  /** Chats whose coverage is not proven complete (bounded by the caller's limit). */
  gapChatIds: string[];
  gapCount: number;
}

export interface ChatListFilter {
  status?: ConversationStatus;
  assignee?: string;
  unassigned?: boolean;
  /** Open or pending: the conversation still needs handling. */
  needsAttention?: boolean;
  /** #585: free-text discovery over chat name, CRM contact name, phone, and JID. */
  query?: string;
  /** #585: true = groups only, false = direct chats only. */
  isGroup?: boolean;
  /** #585: only chats with unread messages. */
  unreadOnly?: boolean;
  /** #585: CRM tag name (exact, case-insensitive) the contact must carry. */
  tag?: string;
  /** #585: CRM dossier stage the contact must be in. */
  stage?: ContactStage;
  /** #585: discovery sort; defaults to last_active. */
  sortBy?: ChatListSort;
  /** #585: opaque keyset cursor minted by a previous page of the same sort. */
  cursor?: string;
  /** #585: page size 1–100 for listChatsPage; listChats ignores paging. */
  limit?: number;
  /** #585: include lastMessage + excerpt fields (default true). */
  includeLastMessage?: boolean;
}

/** #585: CRM contact summary attached to a chat-list item when a dossier exists. */
export interface ChatContactSummary {
  name: string;
  stage: ContactStage;
  tags: string[];
}

/** #585: one chat-list discovery row: the chat plus its triage summaries. */
export interface ChatListItem extends ChatSummary {
  /** Present only when a CRM dossier exists for the chat. */
  contact?: ChatContactSummary;
  /** Bounded last-message excerpt (see chat-list-query); absent when opted out or empty. */
  lastMessageExcerpt?: string;
  excerptTruncated?: boolean;
  /**
   * The chats row does not record who sent the last message, so excerpts are
   * framed as untrusted data for external readers (#581/#583 composition).
   */
  excerptProvenance?: 'untrusted';
  /** Groups only: distinct senders observed in stored messages (no group-metadata store exists). */
  observedParticipantCount?: number;
}

/** #585: one page of chat-list discovery results. */
export interface ChatListPage {
  chats: ChatListItem[];
  /** Present only when another page exists; present it with the same sort/filter set. */
  nextCursor?: string;
  hasMore: boolean;
  sortBy: ChatListSort;
}

export interface DurationAggregate {
  count: number;
  averageMs?: number;
  medianMs?: number;
}

export interface ConversationMetrics {
  totalChats: number;
  statusCounts: Record<ConversationStatus, number>;
  /** Open + pending conversations. */
  needsAttention: number;
  /** Open or pending conversations with no assignee. */
  unassignedNeedsAttention: number;
  reopenedConversations: number;
  totalReopens: number;
  /** Has a first inbound, no first response yet, and is not resolved. */
  awaitingFirstResponse: number;
  firstResponse: DurationAggregate;
  firstHumanResponse: DurationAggregate;
}

export type ConversationLifecycleEventKind =
  | 'status_changed' | 'reopened' | 'assigned' | 'unassigned'
  | 'first_inbound' | 'first_response' | 'first_human_response';

export interface ConversationLifecycleEvent {
  id: string;
  chatId: string;
  kind: ConversationLifecycleEventKind;
  fromStatus?: ConversationStatus;
  toStatus?: ConversationStatus;
  assignee?: string;
  /** 'owner' for cockpit/API/MCP actions, 'inbound' for customer-driven changes, 'agent' for sends, 'helpdesk' for #504 Chatwoot-driven sync. */
  actor: 'owner' | 'system' | 'inbound' | 'agent' | 'helpdesk';
  createdAt: number;
}

/**
 * #292: when the assistant may speak in a group. `all` is the behaviour before the rule existed,
 * `assist` gates on addressing, open questions and a cooldown, `mentions_only` needs a mention
 * or a reply to the assistant, and `off` never replies.
 */
export const GROUP_POLICIES = ['all', 'assist', 'mentions_only', 'off'] as const;
export type GroupPolicy = (typeof GROUP_POLICIES)[number];

export interface ModelRoutingTrace {
  selectedModel: string;
  tier: 'trivial' | 'standard' | 'complex';
  confidence: number;
  routerLatencyMs: number;
  reason: string;
  bypassed?: boolean;
}

export interface WorldPredictionTrace {
  factors: [number, number, number, number];
  predictedOverrideProb: number;
  predictedUtility: number;
  uncertainty: number;
}

export interface ExternalToolTrace {
  namespacedName: string;
  serverName: string;
  rawToolName: string;
  args: Record<string, unknown>;
  risk: 'readOnly' | 'mutating';
  decision: 'execute' | 'require_approval' | 'deny' | 'dry_run_skipped';
  ok?: boolean;
  error?: string;
  durationMs?: number;
}

export interface TemporalEnvelopeTrace {
  observedAt: string;
  timezone: string;
  localTime: string;
  freshnessClass: 'STATIC' | 'VERSIONED' | 'VOLATILE' | 'LIVE';
  evidenceRequired: boolean;
  detectedDomains: string[];
  isHighRisk: boolean;
}

export interface TemporalAuditTrace {
  pass: boolean;
  severity: 'pass' | 'warn' | 'block';
  reasons: string[];
  staleYearDetected: boolean;
  spoofedEvidence: boolean;
}

export interface SecurityAlertTrace {
  detected: boolean;
  severity: 'medium' | 'high';
  categories: string[];
  matchedPatterns: string[];
  reason: string;
  autoFallbackMode?: AgentMode;
}

/**
 * #292: a group reply that the model judged sensitive; it goes to the owner as a draft.
 * 'unspecified' is a flag the model gave in a form outside the three named kinds.
 */
export type GroupIntervention = 'correction' | 'dispute' | 'personal' | 'unspecified';

/** #464: media a reply carries with it — a product cover photo, or an owner-approved voice presentation. */
export type MediaAttachment =
  | { kind: 'image'; url: string; caption?: string; sku?: string }
  | { kind: 'voice_presentation'; text: string; sku?: string };

export interface AgentDecision {
  action: AutonomyAction;
  intent: string;
  replyText?: string;
  sendAsVoiceNote?: boolean;
  /** #464: product media sent after the text reply, through the send ledger. */
  mediaAttachments?: MediaAttachment[];
  reasoning: string;
  confidence: number;
  simulatedDelayMs: number;
  suggestedReaction?: string;
  extractedFacts?: string[];
  extractedCommitments?: string[];
  contactStage?: ContactStage;
  /** Group chats only; undefined when the model flagged nothing. */
  groupIntervention?: GroupIntervention;
  modelRouting?: ModelRoutingTrace;
  worldPrediction?: WorldPredictionTrace;
  externalToolCalls?: ExternalToolTrace[];
  temporalEnvelope?: TemporalEnvelopeTrace;
  temporalAudit?: TemporalAuditTrace;
  securityAlert?: SecurityAlertTrace;
  /** #333: set when a closing turn was answered by code with a reaction or a couple of words. */
  acknowledgement?: AcknowledgementTrace;
  /** #418: reply buttons/list to offer with this reply; replyText carries the prompt body. */
  interactive?: InteractivePayload;
  /** #459: the prompt versions pinned at turn start that produced this decision. */
  promptStamp?: PromptStamp;
  /** #497: native poll to offer with this reply; the poll question is the prompt. */
  poll?: PollPayload;
  /** #418: the matched tap this turn answers, when the customer tapped a choice. */
  interactiveSelection?: InteractiveSelection;
  /** #622: owner-configured location/card this turn sends, selected by id only. */
  shareSelection?: ShareSelection;
  /** #461: set when the booking lane answered this turn (offer, hold, confirm, …). */
  booking?: BookingTrace;
  /** #461: the bookable service the model named by id, before the lane resolves it. */
  bookingSelection?: { serviceId: string; providerId: string };
  /** #415: set when a deterministic automation already replied this turn and the moderator stood down. */
  automationStandDown?: AutomationStandDownTrace;
  /** #320: the commercial claims a reply states and which of them nothing in the turn backs up. */
  claimGate?: ClaimGateTrace;
  grounding?: { mode: KnowledgeMode; state: 'evidence' | 'empty' | 'unavailable'; hits: number; truncated: boolean };
  /** #335: what the register check found in the reply that goes out or waits as a draft. */
  registerFindings?: RegisterFinding[];
  /** #324: what the reply actually sounds like, for the drift indicator. */
  styleMetrics?: StyleMetrics;
  /** #322: the checks the model stated before writing the reply. */
  checks?: DecisionChecks;
  /** #294: what this turn says about the customer, when the model stated it and it parsed. */
  customerState?: CustomerTurnState;
  /** #321: rule ids this turn was matched against. */
  rulesConsidered?: string[];
  /** #321: rule ids actually injected into the system instruction for this turn. */
  rulesInjected?: string[];
  /** #321: the full rule trace for this turn: what fired, why, and what did not. */
  ruleTrace?: DecisionRuleTrace;
}

/** #321: one rule that fired for a turn, with the condition that fired it. */
export interface RuleTraceMatch {
  ruleId: string;
  via: 'always' | 'intent' | 'keyword' | 'continuous';
  /** The keyword or intent that matched, when the rule fired on a condition. */
  detail?: string;
  /** Where the matched intent came from: carried from the previous turn, or classified this turn. */
  intentSource?: 'previous_turn' | 'classified';
  /** The rule text as injected, so the dashboard shows what the reply was written under. */
  action: string;
  /** True when the rule fired on approved wording the reply had to fill, not write freely. */
  template?: boolean;
  /** Owner-approved values this rule carried into the claim gate's evidence set. */
  allowedValues?: Array<{ kind: 'amount'; value: number; currency?: string } | { kind: 'percent'; value: number }>;
  /** Promise kinds this rule allowed the reply to make (#320 scoped commitment sources). */
  commitments?: Array<'free' | 'guarantee' | 'refund' | 'same_day'>;
  /** True when the rule matched only after the reply was written, so the reply was held. */
  late?: boolean;
  /** True when the rule rode its continuous window instead of matching this turn. */
  carried?: true;
  /** Turns the window covered including this one, when the rule was carried. */
  turnsRemaining?: number;
  /** The rule's full continuous window, when the rule is continuous. */
  continuousTurns?: number;
}

/** #321: one rule that did not fire, with the reason the dashboard shows. */
export interface RuleTraceMiss {
  ruleId: string;
  reason: 'intent_unknown' | 'intent_mismatch' | 'keyword_miss' | 'cap_overflow';
  /** The known intent, when the rule named a different one; the match kind, on a cap overflow. */
  detail?: string;
}

/** #321: which rules a turn was matched against, which fired, and why the rest did not. */
export interface DecisionRuleTrace {
  rulesConsidered: string[];
  rulesInjected: string[];
  matches: RuleTraceMatch[];
  misses: RuleTraceMiss[];
  /** The intent the final matching used, when one was known. */
  intent?: string;
  intentSource?: 'previous_turn' | 'classified';
  /** Continuous windows still open after this turn: rule, turns left, full window. */
  continuousWindows?: Array<{ ruleId: string; turnsRemaining: number; continuousTurns: number }>;
}

/** #322: the short structured answers a model gives before it writes the reply. */
export interface DecisionChecks {
  customerNeed?: string;
  applicableRuleIds: string[];
  hardRuleConflict?: string;
  factsUsed: StatedFact[];
  commercialClaims: string[];
  risk?: string;
}
export interface StatedFact {
  fact: string;
  source: string;
}

/** #324: a deterministic read of a reply's voice. */
export interface StyleMetrics {
  words: number;
  characters: number;
  /** Dialect markers found, in order of appearance. */
  dialectMarkers: string[];
  /** Formal openers found anywhere in the reply; any of them is a register slip. */
  formalOpeners: string[];
}

/** #415: how one automation reply dispatch ended. 'unknown' may have reached the customer. */
export type AutomationDispatchDisposition = 'dispatched' | 'unknown' | 'failed';

export interface AutomationReplyDispatch {
  ruleId?: string;
  disposition: AutomationDispatchDisposition;
  intentId?: string;
  /** Raw send-intent state the disposition was classified from, when known. */
  state?: string;
}

/**
 * #415: the automation outcome for one inbound turn. 'dispatched' means at least one
 * customer-visible reply went out; 'unknown' means none is proven sent but at least one
 * may have arrived; 'failed' means every attempted reply provably never left.
 */
export interface AutomationTurnSignal {
  disposition: 'none' | AutomationDispatchDisposition;
  ruleIds: string[];
  dispatches: AutomationReplyDispatch[];
  dispatchedCount: number;
  failedCount: number;
  unknownCount: number;
}

/** #415: why a draft is being held instead of sent; #416 reuses this shape for cap handoffs. */
export type DraftHold =
  | {
    kind: 'automation_standdown';
    reason: 'automation_already_replied' | 'automation_dispatch_unknown';
    disposition: 'dispatched' | 'unknown';
    ruleIds: string[];
    heldAt: number;
    /** Deterministic internal note for the owner; no model call, bounded quote of the inbound. */
    handoffNote: string;
  }
  | {
    /** #416: the conversation reached the owner's autopilot reply cap, so a human takes over. */
    kind: 'reply_cap';
    reason: 'autopilot_reply_cap' | 'autopilot_reply_cap_unavailable';
    used: number | null;
    cap: number;
    heldAt: number;
    handoffNote: string;
  };

/** #415: why no autopilot reply was sent after an automation reply. */
export interface AutomationStandDownTrace {
  reason: 'automation_already_replied' | 'automation_dispatch_unknown';
  /** 'draft': the reply is kept for owner approval. 'suppressed': nothing sendable remained (e.g. reaction-only). */
  outcome: 'draft' | 'suppressed';
  disposition: 'dispatched' | 'unknown';
  ruleIds: string[];
  dispatchedCount: number;
  failedCount: number;
  unknownCount: number;
  heldDraftId?: string;
  expiresAt?: number;
  /** True when the reply's reaction was dropped because the automation already answered. */
  suppressedReaction?: boolean;
  /** True when the turn was already held (copilot) and this trace only annotates that draft. */
  alreadyHeld?: boolean;
  handoffNote: string;
}

/**
 * #320: one claim's verdict, so the dashboard shows not only what held a reply but what backed
 * each claim that passed: the catalog row, the composed bundle, the official BrandBrain fact
 * (source and version), or the owner rule that approved it.
 */
export interface ClaimEvidenceRecord {
  claim: string;
  kind: 'amount' | 'percent' | 'commitment' | 'words';
  /** Amounts in major units; percents as 0 to 100. Absent for promises and prices in words. */
  value?: number;
  currency?: string;
  verdict: 'verified' | 'unverified';
  /** What backed the claim: `catalog:<SKU>`, `bundle:<SKU>+<SKU>`, `brandbrain:<source>@<version>`, `owner-rule:<id>`. */
  source?: string;
}

/**
 * #320: what the code check read out of a reply before it was sent. `claims` is every price,
 * percentage and promise found; `unverified` is the subset the turn's evidence does not hold;
 * `evidence` names what was allowed to back a claim, so the owner can see why one passed.
 */
export interface ClaimGateTrace {
  claims: string[];
  unverified: string[];
  evidence: string[];
  /** Per-claim fact/value/verdict records; absent on traces written before they existed. */
  records?: ClaimEvidenceRecord[];
}

/** #320 backfill: one audited run of the historical claim-trace backfill. Counts only —
 * the per-turn detail is returned live by the run and never stored. */
export interface ClaimBackfillRunRecord {
  id: string;
  actor: string;
  dryRun: boolean;
  startedAt: number;
  finishedAt: number;
  batchSize: number;
  cursor?: string;
  nextCursor?: string;
  done: boolean;
  counts: {
    chatsScanned: number;
    candidates: number;
    paired: number;
    written: number;
    alreadyPresent: number;
    ambiguous: number;
    unpaired: number;
    ineligible: number;
  };
}

/** #333: what kind of closing message the customer sent. */
export type ClosingKind = 'thanks' | 'ok' | 'hold' | 'emoji_only';
/** #333: how the owner wants closing messages answered; 'off' sends them to the model as before. */
export type AcknowledgementPreference = 'off' | 'reaction_preferred' | 'short_text_preferred';
export interface AcknowledgementTrace {
  kind: ClosingKind;
  /**
   * 'none': the agent had already acknowledged, so the thread is left closed.
   * 'held': the owner's acknowledgement rule sends nothing (ignore) or hands the chat to a person.
   */
  mode: 'reaction' | 'short_text' | 'none' | 'held';
  /** With a reaction: the short text to send instead if the reaction cannot be delivered. */
  fallbackText?: string;
}

export interface PolicyRule {
  id: string;
  intent: string;
  effect: PolicyEffect;
  action?: AutonomyAction;
  minConfidence?: number;
}

export interface PolicyConfig {
  version: number;
  defaultAction: AutonomyAction;
  minConfidence: number;
  rules: PolicyRule[];
}

/**
 * #258 slice 9: durable record for a stored designed voice. The consent
 * attestation states the voice is a synthetic design from a written
 * profile, not a clone of a real person made without their consent.
 */
export interface DesignedVoiceRecord {
  provider: 'google';
  providerVoiceId: string;
  createdBy: 'owner' | 'mcp';
  createdAt: string;
  consent: {
    attested: true;
    /**
     * #258 slice 13: cloning a real voice carries its own consent
     * statement; a cloned record with the design statement (or a
     * designed record with the clone statement) is invalid fail-closed.
     */
    statement: 'synthetic-voice-design-v1' | 'voice-clone-consent-v1';
    attestedAt: string;
  };
  /**
   * #258 slice 13: present only on voices cloned from samples.
   * Provenance is hashes and upload facts, erased with the profile on
   * erasure. #258 slice 14: samples may be retained opt-in in the
   * encrypted sample store (AES-256-GCM, bounded expiry) so the voice
   * can be re-cloned; retention is consent-gated and the record says
   * exactly whether samples are held.
   */
  clone?: ClonedVoiceProvenance;
  /**
   * #258 slice 10: lifecycle tombstone. Absent means active. A revoked
   * or deleted voice stays on the (disabled) profile so the owner can
   * see what happened and retry a failed provider deletion; synthesis
   * refuses every non-active state fail-closed.
   */
  lifecycle?: DesignedVoiceLifecycle;
  /** #258 slice 10: usage audit — successful syntheses only. */
  usage?: DesignedVoiceUsage;
}

export type DesignedVoiceLifecycleState = 'active' | 'consent_revoked' | 'deleted' | 'provider_delete_failed';

export interface DesignedVoiceLifecycle {
  state: Exclude<DesignedVoiceLifecycleState, 'active'>;
  updatedAt: string;
  updatedBy: 'owner' | 'mcp';
  /** Provider-side deletion outcome, when a deletion was attempted. */
  providerDeleteStatus?: 'deleted' | 'already_absent' | 'failed' | 'unsupported';
  /** Bounded machine-readable failure detail (never provider prose). */
  providerDeleteError?: string;
  /** True when an erasure removed local data but provider deletion is still owed. */
  erasurePending?: true;
}

export interface DesignedVoiceUsage {
  synthesisCount: number;
  lastUsedAt?: string;
}

/**
 * #258 slice 13: provenance for a voice cloned from samples. The
 * provider verified a consent recording from the same speaker before
 * creating the voice; this record keeps the audit facts (who uploaded,
 * whose voice, sample hashes). #258 slice 14: with retention consent
 * the samples themselves are held encrypted (never in this record) so
 * the voice can be re-cloned; the retention fields below are present
 * exactly when `samplesRetained` is true.
 */
export interface ClonedVoiceProvenance {
  /** Whose voice was cloned: the uploader's own, or a consenting donor's. */
  sampleOwnership: 'own_voice' | 'consented_donor';
  /** Present (true) only for donor clones: the donor's consent was attested. */
  donorConsentAttested?: true;
  sourceAudioSha256: string;
  consentAudioSha256: string;
  sourceAudioBytes: number;
  consentAudioBytes: number;
  sampleFormat: 'wav-pcm16-mono-24khz';
  uploadedBy: 'owner' | 'mcp';
  uploadedAt: string;
  /** The provider verified the consent recording matches the source speaker. */
  consentVerifiedByProvider: true;
  /**
   * True only when the encrypted sample store holds both samples under
   * a retention consent with a bounded expiry. False means the raw
   * samples were discarded after the provider call (slice 13 behavior).
   */
  samplesRetained: boolean;
  /** Present (true) only when retained: retention was consented to. */
  retentionConsentAttested?: true;
  /** Present (true) only for retained donor clones: the donor consented to retention. */
  donorRetentionConsentAttested?: true;
  /** When the samples entered the encrypted store. */
  retainedAt?: string;
  /** Retention expiry; after this the store purges the samples. */
  retentionExpiresAt?: string;
}

export interface VoiceProfile {
  id: string;
  name: string;
  voice: string;
  model: 'gemini-3.8-flash-tts' | 'gemini-3.8-flash-lite-tts';
  style: string;
  enabled: boolean;
  /** Present when `voice` is a stored designed voice (`voice_…`). */
  designed?: DesignedVoiceRecord;
}

export type KnowledgeMode = 'search' | 'direct_read';

export interface CustomerKnowledgeSource {
  sourceId: string;
  versionId: string;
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
  /**
   * #297: intents whose autopilot threshold may be raised to the shadow
   * calibrator's candidate (raise-only, 50 labelled outcomes minimum).
   * Absent or empty: the fixed threshold applies everywhere.
   */
  calibratedGateIntents?: string[];
  /** #297: error-rate target (owner edits/rejections) for the calibrated gate, 0.01-0.2; default 0.05. */
  calibratedGateTargetErrorRate?: number;
  simulateTypingDelay: boolean;
  minTypingDelayMs: number;
  maxTypingDelayMs: number;
  voiceName?: string;
  voiceProfiles?: VoiceProfile[];
  /** WA-AUDIT-10 (#251): owner-chosen self-introduction; the never-claim-human guardrail is fixed. */
  disclosure?: DisclosurePolicy;
  /** #329: the owner can turn emoji reactions off entirely; on by default. */
  reactions?: 'on' | 'off';
  /** #333: answer thanks, "تمام", "ثواني" and friendly emoji without a model call; off by default. */
  acknowledgements?: AcknowledgementPreference;

  /**
   * #320: what an unverified price, discount or promise does to a reply. 'enforce' (the default) holds
   * it as a draft; 'warn_only' keeps the owner's reply going and records the claims on the draft and
   * the decision. Only the owner can choose 'warn_only'.
   */
  claimGate?: ClaimGateMode;
  /** Only explicitly shared current document versions can enter customer prompts. */
  customerKnowledgeSources?: CustomerKnowledgeSource[];
  consultBeforeReply?: boolean;
  knowledgeMode?: KnowledgeMode;

  /**
   * #335: what to do with assistant-style register. 'off' checks nothing, 'report' records the findings
   * on the decision and the draft, 'fix' also applies the safe edits. Default 'report'.
   */
  registerCheck?: RegisterCheckMode;
  /** #331: typing speed the indicator imitates, in characters per second. */
  charsPerSecond?: number;
  /** #331: the whole pacing plan never runs longer than this. */
  maxReplyLatencyMs?: number;
  /** #331: mark the customer's message read before the agent types. */
  readReceipts?: boolean;
  /** #321: the always-on core, at most seven short lines; defaults live in domain/constitution. */
  constitution?: string[];
  /** #332: whether a newer customer message withdraws the rest of a multi-bubble reply; default is yes. */
  cancelOnNewMessage?: 'remaining_bubbles' | 'never';
  /** #500: reject incoming WhatsApp calls automatically; off by default so ringing behavior is unchanged until the owner opts in. */
  callAutoReject?: boolean;
  /** #500: text sent once after a call ends unanswered, redirecting the caller to messaging; empty disables it. */
  callFallbackText?: string;
  /** #500: minimum minutes between fallback texts to the same contact; 0 disables the cooldown. */
  callFallbackCooldownMinutes?: number;
  /** #503: attach SSRF-guarded link previews to outbound text; on unless the owner turns it off. */
  linkPreviews?: boolean;
  /** #458: live flywheel judge over completed turns; on by default, read-only (proposals never auto-apply). */
  flywheelEnabled?: boolean;
  /** #458: fraction of eligible turns the flywheel judges, 0..1; deterministic per turn. */
  flywheelSamplingRate?: number;
  /** #458: judge model-call budget per flywheel run. */
  flywheelMaxJudgeCallsPerRun?: number;
  /** #458: judge model-call budget per day across runs. */
  flywheelMaxJudgeCallsPerDay?: number;
  /**
   * #508: owner-set randomized reply delay. Each turn samples its wait
   * uniformly inside [min, max] seconds, counted from the burst close with
   * model time included. 0/0 (the default) keeps today's timing. This is
   * the wait before replying, distinct from the per-bubble typing
   * simulation (minTypingDelayMs/maxTypingDelayMs).
   */
  replyDelayMinSeconds?: number;
  replyDelayMaxSeconds?: number;
  /** #496: hold composition while the customer is typing, within hard caps; on by default. */
  presenceAwareTurnTaking?: boolean;
  /** #331: appear online always, or only while a reply is being sent (Baileys only). */
  presenceMode?: PresenceMode;
  /** #257: account-level outbound budget gate for Baileys numbers; off until the owner enables it. */
  outboundGateEnabled?: boolean;
  /** #257: initiated-send budgets per rolling minute/hour/day for the paired number. */
  outboundPerMinute?: number;
  outboundPerHour?: number;
  outboundPerDay?: number;
  /** #257: newly paired numbers ramp from the start percent of the budget over this many days. */
  outboundWarmupEnabled?: boolean;
  outboundWarmupDays?: number;
  outboundWarmupStartPercent?: number;
  /** #257: when false (default), initiated sends need prior inbound history or explicit opt-in. */
  outboundAllowColdOutreach?: boolean;
  /** #257: pause proactive sends automatically on opt-out spikes, disconnects and low reply rates. */
  outboundAutoPauseEnabled?: boolean;
  outboundOptOutSpikeThreshold?: number;
  outboundDisconnectThreshold?: number;
  outboundLowReplyMinSample?: number;
  outboundLowReplyRatePercent?: number;
  /** #493: verify numbers are on WhatsApp before first send / broadcast / import; on by default, fail-safe on check errors. */
  whatsappVerificationEnabled?: boolean;
  /** #493: days a positive verification verdict stays fresh (1-365). */
  whatsappVerificationPositiveTtlDays?: number;
  /** #493: days a negative verification verdict stays fresh (1-90); shorter, numbers register later. */
  whatsappVerificationNegativeTtlDays?: number;
  /** #622: owner-configured business locations the moderator may send, by id only. */
  businessLocations?: BusinessLocationSource[];
  /** #622: owner-configured shareable contact cards the moderator may send, by id only. */
  shareableContactCards?: ShareableContactCardSource[];
}

export type PresenceMode = 'always_online' | 'online_when_replying';
export type RegisterCheckMode = 'off' | 'report' | 'fix';
/** #335: what a finished reply reads like, found by code and never by a model. */
export type RegisterFindingKind = 'unrequested_list' | 'heading' | 'punctuation' | 'stock_phrase' | 'regreeting';
export interface RegisterFinding {
  kind: RegisterFindingKind;
  /** What was found, for the owner reading the draft; never the whole reply. */
  detail: string;
}

export type ClaimGateMode = 'enforce' | 'warn_only';

export type DisclosureMode = 'off' | 'first_message' | 'always_signature';
export type IdentityQuestionResponse = 'answer_honestly' | 'handoff_to_human';
export interface DisclosurePolicy {
  mode: DisclosureMode;
  /** Owner-written introduction; empty uses a short default in the persona language. */
  text: string;
  /** What happens when someone sincerely asks whether they are talking to a bot. */
  identityQuestion: IdentityQuestionResponse;
}

export type ConnectionState = 'disconnected' | 'connecting' | 'qr_ready' | 'pairing_code_ready' | 'connected' | 'failed';

export interface PairingState {
  state: ConnectionState;
  qrDataUrl?: string;
  pairingCode?: string;
  connectedUser?: {
    id: string;
    name?: string;
    phone?: string;
  };
  error?: string;
  updatedAt: number;
}

export interface PendingToolCall {
  namespacedName: string;
  serverName: string;
  toolName: string;
  args: Record<string, unknown>;
  risk: 'readOnly' | 'mutating';
  reason?: string;
  proposedFollowUp?: string;
  /** #447: set only on a held customer-lane planner write (serverName 'bounded-planner'). */
  plannerBrandId?: string;
  plannerWorkflowId?: string;
  plannerScope?: string;
}

/** #297: the gate verdict that produced a draft, kept so its outcome can calibrate the gate. */
export interface DraftGateTrace {
  action: string;
  reason: string;
  matchedRuleId?: string | null;
  minConfidence?: number;
  agentMode?: string;
  features?: DraftDecisionFeatures;
}

export interface AgentDraft {
  id: string;
  chatId: string;
  incomingMessageId: string;
  incomingText: string;
  proposedReply: string;
  /** #297: the classified intent this draft answers; absent on drafts saved before outcome recording. */
  intent?: string;
  /** #297: the gate verdict behind this draft, recorded into draft_outcomes at save time. */
  gate?: DraftGateTrace;
  sendAsVoiceNote?: boolean;
  /** #418: interactive prompt held with the draft; approval sends it as choices, not plain text. */
  interactive?: InteractivePayload;
  /** #497: native poll held with the draft; approval sends it as a poll, not plain text. */
  poll?: PollPayload;
  /** #622: configured location/card held with the draft; approval sends it by id. */
  shareSelection?: ShareSelection;
  reasoning: string;
  confidence: number;
  status: 'pending' | 'approved' | 'rejected' | 'sent' | 'expired';
  createdAt: number;
  /** #415: held drafts expire at this time and can no longer be approved into a send. */
  expiresAt?: number;
  /** #415: set when the draft is held because an automation already answered the turn. */
  hold?: DraftHold;
  modelRouting?: ModelRoutingTrace;
  toolCall?: PendingToolCall;
  /** #308: set on a message to an employee drafted by the executive assistant, never on a customer reply. */
  executive?: ExecutiveDraftOrigin;
  /** #320: kept with the draft so the dashboard can show what held it. */
  claimGate?: ClaimGateTrace;
  /** #321: kept with the draft so the dashboard shows which rules the reply was written under. */
  ruleTrace?: DecisionRuleTrace;
  /** #459: the prompt versions that produced this draft; approval sends carry the same stamp. */
  promptStamp?: PromptStamp;
}

/** #308: why the executive assistant drafts a message to an employee. */
export const EXECUTIVE_DRAFT_PURPOSES = ['command', 'nudge', 'check_in', 'mediation'] as const;
export interface ExecutiveDraftOrigin {
  purpose: typeof EXECUTIVE_DRAFT_PURPOSES[number];
  employeeChatId: string;
  /** Attribution and contract text explicitly included in a reviewed command draft. */
  requiredBriefing?: string;
}

export const CONTACT_STAGES = ['lead', 'qualified', 'negotiation', 'customer', 'vip', 'archived'] as const;
export type ContactStage = (typeof CONTACT_STAGES)[number];

/** #625: lifecycle of one dossier fact/commitment against message corrections (#495). */
export type DossierFactStatus = 'active' | 'stale' | 'retracted' | 'superseded';

/** #625: where a dossier record came from; `unknown` marks pre-provenance legacy rows. */
export type DossierFactProvenance = 'extraction' | 'operator' | 'unknown';

/** #625: why a dossier record stopped asserting its text. */
export type DossierRetractReason = 'source_edited' | 'source_deleted' | 'support_vanished' | 'operator';

/**
 * #625: one dossier fact or commitment with its message provenance. Only
 * `active` records project into `ContactDossier.facts`/`commitments` (and
 * therefore into model context); `stale` records wait for re-extraction,
 * `retracted`/`superseded` records are tombstones kept for audit.
 */
export interface DossierFactRecord {
  id: string;
  text: string;
  /** Messages that support this record; empty for operator/unknown provenance. */
  sourceMessageIds: string[];
  provenance: DossierFactProvenance;
  status: DossierFactStatus;
  createdAt: number;
  updatedAt: number;
  staleSince?: number;
  retractedAt?: number;
  retractReason?: DossierRetractReason;
  supersededById?: string;
}

export interface ContactDossier {
  chatId: string;
  name: string;
  phone?: string;
  stage: ContactStage;
  /** Active fact texts only (#625): stale/retracted records never project here. */
  facts: string[];
  /** Active commitment texts only (#625). */
  commitments: string[];
  /** #625: full fact records incl. provenance and tombstones. */
  factRecords?: DossierFactRecord[];
  /** #625: full commitment records incl. provenance and tombstones. */
  commitmentRecords?: DossierFactRecord[];
  preferredTone?: string;
  notes?: string;
  updatedAt: number;
}

/** #582: one chat's stored inbound activity for a set of sender JIDs. */
export interface SenderChatActivity {
  chatId: string;
  messageCount: number;
  lastMessageId: string;
  lastMessageAt: number;
  lastText: string;
  lastSenderName?: string;
}

/** #582: push-name evidence for one sender JID, from stored messages only. */
export interface SenderNameEvidence {
  sender: string;
  senderName: string;
  lastMessageAt: number;
}
