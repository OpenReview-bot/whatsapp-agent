import type { BusinessHoursConfig } from './business-hours';
import type { ReplyDelayShapingConfig } from './reply-delay-shaping';
import type { GroupAntiForwardConfig } from './group-anti-forward';
import type { BusinessLocationSource, ShareableContactCardSource } from './shareable-sources';
import type { AcknowledgementPreference } from './types';

/** #270: moderator persona, voice and disclosure types, split out of domain/types.ts. */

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
  /** ADR-0003: present only on donor clones that named a consented roster member. */
  donorRoster?: VoiceDonorRosterProvenance;
}

/** ADR-0003: the roster member a donor clone names, scoped to one owner's project. */
export interface VoiceDonorRosterLink {
  workspaceId: string;
  projectId: string;
  memberId: string;
}

/** The link as verified at clone time; every later use must match `consentGeneration`. */
export interface VoiceDonorRosterProvenance extends VoiceDonorRosterLink {
  consentGeneration: number;
  verifiedAt: string;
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
  /** #1040: 'mirror' answers a customer's voice note with a voice note; 'when_asked' (default) only when the model chooses voice. */
  voiceReplyMode?: 'when_asked' | 'mirror';
  /** #1040 item 12: optional length cap (100-2000 chars); longer voice replies speak a summary + send full text. */
  voiceSummaryMaxChars?: number;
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
  /** #1040: when to send the read receipt: immediately on admission (default) or right before replying. */
  readReceiptsTiming?: 'on_arrival' | 'at_reply';
  /** #1040: optional length-based and IANA night-hour reply delay shaping (default off). */
  replyDelayShaping?: ReplyDelayShapingConfig;
  /** #1040 item 8: run a bounded fail-open self-review pass when replyDelay has headroom (default false). */
  presendSelfReviewEnabled?: boolean;
  /** #321: the always-on core, at most seven short lines; defaults live in domain/constitution. */
  constitution?: string[];
  /** #332: whether a newer customer message withdraws the rest of a multi-bubble reply; default is yes. */
  cancelOnNewMessage?: 'remaining_bubbles' | 'never';
  /** #500: reject incoming WhatsApp calls automatically; off by default so ringing behavior is unchanged until the owner opts in. */
  callAutoReject?: boolean;
  /** #500: text sent once after a call ends unanswered, redirecting the caller to messaging; empty disables it. */
  callFallbackText?: string;
  /** #1057: what an unanswered call gets back: `text` (default), `voice` or `voice+text`. */
  callFallbackMode?: 'text' | 'voice' | 'voice+text';
  /** #1057: what the voice-note fallback says, in the persona voice; empty speaks the fallback text. */
  callFallbackVoiceText?: string;
  /** #970: the owner's WhatsApp catalog link (https://wa.me/c/<digits>); empty clears it. */
  catalogLink?: string;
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
  /**
   * #906: business-hours customer lane — out-of-hours notice and session
   * greeting with reply buttons, evaluated in the owner's zone. Absent or
   * enabled:false (the default) keeps today's behavior exactly.
   */
  businessHours?: BusinessHoursConfig;
  /**
   * #961: group anti-forward guard (flag-only v1). Absent or enabled:false
   * (the default) keeps today's behavior exactly; per-group opt-in, modes,
   * and exemptions live in the config. Never deletes, mutes, or sends.
   */
  groupAntiForward?: GroupAntiForwardConfig;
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
