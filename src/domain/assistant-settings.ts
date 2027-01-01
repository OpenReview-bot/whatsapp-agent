import { isDesignedVoiceRecord } from './designed-voices';
import { isRecord } from './sqlite-values';
import { VERIFICATION_MAX_NEGATIVE_TTL_DAYS, VERIFICATION_MAX_POSITIVE_TTL_DAYS } from './whatsapp-verification';
import { POLICY_RULE_INTENTS } from './moderator-intents';
import { isConstitution } from './constitution';
import { isCatalogLink } from './catalog-link';
import { validateBusinessLocations, validateShareableContactCards } from './shareable-sources';
import { isBusinessHoursConfig } from './business-hours';
import { isValidReplyDelayShaping } from './reply-delay-shaping';
import { isGroupAntiForwardConfig } from './group-anti-forward';
import type { CustomerKnowledgeSource, DisclosurePolicy, ModeratorPersona, PolicyConfig, PolicyRule, AutonomyAction, VoiceProfile } from './types';
import { isCalibratedGateIntents, isCalibratedGateTargetErrorRate } from './calibrated-gate';

const bounded = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

/** #500: call-handling owner controls; shared by validation, defaults, and the handler. */
export const CALL_FALLBACK_TEXT_MAX_LENGTH = 500;
/** #508: the reply-delay range ceiling, in seconds (ten minutes). */
export const REPLY_DELAY_MAX_SECONDS = 600;

/**
 * #508: the cross-field rule every settings boundary enforces on the merged
 * range: reject min > max instead of silently swapping. Returns the error
 * message, or undefined when the range is sound.
 */
export function replyDelayRangeError(minSeconds: number, maxSeconds: number): string | undefined {
  return minSeconds > maxSeconds ? 'Minimum reply delay exceeds maximum' : undefined;
}
export const CALL_FALLBACK_COOLDOWN_MAX_MINUTES = 1440;
export const CALL_FALLBACK_DEFAULT_COOLDOWN_MINUTES = 60;
export const CALL_FALLBACK_DEFAULT_TEXT = 'أهلاً بيك! إحنا بنرد على الرسايل النصية هنا، ابعتلنا رسالتك وهنرد عليك على طول.';
/**
 * #1057: the voice note is synthesized once per missed call, so its wording is capped well below the
 * text's: 240 characters is about fifteen seconds of speech. The default says it is the business
 * assistant and promises no person tried to answer.
 */
export const CALL_FALLBACK_VOICE_TEXT_MAX_LENGTH = 240;
export const CALL_FALLBACK_DEFAULT_VOICE_TEXT = 'أهلاً بيك، معاك المساعد الآلي. مقدرناش نرد على المكالمة دلوقتي، ابعتلنا رسالة أو فويس نوت بطلبك وهنرد عليك في أقرب وقت.';
const numeric = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const action = (value: unknown): value is AutonomyAction => value === 'reply' || value === 'draft' || value === 'ignore' || value === 'human' || value === 'act';
const rule = (value: unknown): value is PolicyRule => isRecord(value) && bounded(value.id, 120) && typeof value.intent === 'string' && POLICY_RULE_INTENTS.includes(value.intent) &&
  (value.effect === 'allow' || value.effect === 'require_approval' || value.effect === 'deny') &&
  (value.action === undefined || action(value.action)) && (value.minConfidence === undefined || numeric(value.minConfidence,0,1));

export function isVoiceProfile(value: unknown): value is VoiceProfile {
  // #258 slice 9: a designed-voice record, when present, must be complete
  // (consent attested) and match the profile's voice id. A legacy profile
  // with a designed id but no record still decodes so stored personas
  // load; save-time and synthesis gates refuse it until attested.
  return isRecord(value) && Object.keys(value).every(key => ['id','name','voice','model','style','enabled','designed'].includes(key)) &&
    bounded(value.id,120) && bounded(value.name,120) && bounded(value.voice,160) &&
    /^[A-Za-z][A-Za-z0-9_-]*$/.test(value.voice) &&
    (value.model === 'gemini-3.8-flash-tts' || value.model === 'gemini-3.8-flash-lite-tts') &&
    typeof value.style === 'string' && value.style.length <= 240 && typeof value.enabled === 'boolean' &&
    (value.designed === undefined || (isDesignedVoiceRecord(value.designed) && value.designed.providerVoiceId === value.voice));
}

export function isVoiceProfiles(value: unknown): value is VoiceProfile[] {
  return Array.isArray(value) && value.length <= 20 && value.every(isVoiceProfile) &&
    new Set(value.map(profile => profile.id)).size === value.length &&
    (value.length === 0 || value.some(profile => profile.enabled));
}

export function isDisclosurePolicy(value: unknown): value is DisclosurePolicy {
  return isRecord(value) && Object.keys(value).every(key => ['mode','text','identityQuestion'].includes(key)) &&
    (value.mode === 'off' || value.mode === 'first_message' || value.mode === 'always_signature') &&
    typeof value.text === 'string' && value.text.length <= 500 &&
    (value.identityQuestion === 'answer_honestly' || value.identityQuestion === 'handoff_to_human');
}

export function isCustomerKnowledgeSources(value: unknown): value is CustomerKnowledgeSource[] {
  return Array.isArray(value) && value.length <= 32 && value.every((pair: unknown) =>
    isRecord(pair) && Object.keys(pair).length === 2 &&
    typeof pair.sourceId === 'string' && /^[0-9a-f]{64}$/.test(pair.sourceId) &&
    typeof pair.versionId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(pair.versionId));
}

export function isPersonaPatch(value: unknown): value is Partial<ModeratorPersona> {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([key,v]) => {
    switch (key) {
      case 'name': case 'language': return bounded(v,120);
      case 'tone': return bounded(v,2000);
      case 'systemPrompt': return bounded(v,30000);
      case 'rules': return Array.isArray(v) && v.length <= 100 && v.every((item: unknown) => bounded(item,2000));
      case 'model': case 'voiceName': return bounded(v,160);
      case 'voiceProfiles': return isVoiceProfiles(v);
      case 'voiceReplyMode': return v === 'when_asked' || v === 'mirror';
      case 'voiceSummaryMaxChars': return numeric(v,100,2000) && Number.isInteger(v);
      case 'disclosure': return isDisclosurePolicy(v);
      case 'reactions': return v === 'on' || v === 'off';
      case 'acknowledgements': return v === 'off' || v === 'reaction_preferred' || v === 'short_text_preferred';
      case 'knowledgeMode': return v === 'search' || v === 'direct_read';
      case 'consultBeforeReply': return typeof v === 'boolean';
      case 'customerKnowledgeSources': return isCustomerKnowledgeSources(v);
      case 'claimGate': return v === 'enforce' || v === 'warn_only';
      case 'registerCheck': return v === 'off' || v === 'report' || v === 'fix';
      case 'charsPerSecond': return numeric(v,1,200) && Number.isInteger(v);
      case 'maxReplyLatencyMs': return numeric(v,0,120000);
      case 'readReceipts': return typeof v === 'boolean';
      case 'readReceiptsTiming': return v === 'on_arrival' || v === 'at_reply';
      case 'replyDelayShaping': return isValidReplyDelayShaping(v);
      case 'presendSelfReviewEnabled': return typeof v === 'boolean';
      case 'constitution': return isConstitution(v);
      case 'cancelOnNewMessage': return v === 'remaining_bubbles' || v === 'never';
      case 'temperature': return numeric(v,0,2);
      case 'minConfidence': return numeric(v,0,1);
      case 'calibratedGateIntents': return isCalibratedGateIntents(v);
      case 'calibratedGateTargetErrorRate': return isCalibratedGateTargetErrorRate(v);
      case 'simulateTypingDelay': return typeof v === 'boolean';
      case 'callAutoReject': return typeof v === 'boolean';
      case 'callFallbackText': return typeof v === 'string' && v.length <= CALL_FALLBACK_TEXT_MAX_LENGTH;
      case 'callFallbackCooldownMinutes': return numeric(v,0,CALL_FALLBACK_COOLDOWN_MAX_MINUTES) && Number.isInteger(v);
      case 'callFallbackMode': return v === 'text' || v === 'voice' || v === 'voice+text';
      case 'callFallbackVoiceText': return typeof v === 'string' && v.length <= CALL_FALLBACK_VOICE_TEXT_MAX_LENGTH;
      case 'linkPreviews': return typeof v === 'boolean';
      case 'catalogLink': return v === '' || isCatalogLink(v);
      case 'flywheelEnabled': return typeof v === 'boolean';
      case 'flywheelSamplingRate': return numeric(v,0,1);
      case 'flywheelMaxJudgeCallsPerRun': return numeric(v,0,1000) && Number.isInteger(v);
      case 'flywheelMaxJudgeCallsPerDay': return numeric(v,0,10000) && Number.isInteger(v);
      case 'whatsappVerificationEnabled': return typeof v === 'boolean';
      case 'whatsappVerificationPositiveTtlDays': return numeric(v,1,VERIFICATION_MAX_POSITIVE_TTL_DAYS) && Number.isInteger(v);
      case 'whatsappVerificationNegativeTtlDays': return numeric(v,1,VERIFICATION_MAX_NEGATIVE_TTL_DAYS) && Number.isInteger(v);
      case 'minTypingDelayMs': case 'maxTypingDelayMs': return numeric(v,0,60000) && Number.isInteger(v);
      case 'replyDelayMinSeconds': case 'replyDelayMaxSeconds': return numeric(v,0,REPLY_DELAY_MAX_SECONDS) && Number.isInteger(v);
      case 'presenceAwareTurnTaking': return typeof v === 'boolean';
      case 'presenceMode': return v === 'always_online' || v === 'online_when_replying';
      case 'outboundGateEnabled': case 'outboundWarmupEnabled':
      case 'outboundAllowColdOutreach': case 'outboundAutoPauseEnabled': return typeof v === 'boolean';
      case 'outboundPerMinute': return numeric(v,0,600) && Number.isInteger(v);
      case 'outboundPerHour': return numeric(v,0,10000) && Number.isInteger(v);
      case 'outboundPerDay': return numeric(v,0,100000) && Number.isInteger(v);
      case 'outboundWarmupDays': return numeric(v,1,90) && Number.isInteger(v);
      case 'outboundWarmupStartPercent': case 'outboundLowReplyRatePercent': return numeric(v,0,100) && Number.isInteger(v);
      case 'outboundOptOutSpikeThreshold': case 'outboundDisconnectThreshold': return numeric(v,1,1000) && Number.isInteger(v);
      case 'outboundLowReplyMinSample': return numeric(v,1,10000) && Number.isInteger(v);
      case 'businessLocations': return validateBusinessLocations(v).ok;
      case 'shareableContactCards': return validateShareableContactCards(v).ok;
      case 'businessHours': return isBusinessHoursConfig(v);
      case 'groupAntiForward': return isGroupAntiForwardConfig(v);
      default: return false;
    }
  });
}

export function isPolicyPatch(value: unknown): value is Partial<PolicyConfig> {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([key,v]) => {
    switch (key) {
      case 'version': return numeric(v,1,Number.MAX_SAFE_INTEGER) && Number.isInteger(v);
      case 'defaultAction': return action(v);
      case 'minConfidence': return numeric(v,0,1);
      case 'rules': return Array.isArray(v) && v.length <= 100 && v.every(rule);
      default: return false;
    }
  });
}

export function decodeAssistantSettings(value: unknown): {persona?: Partial<ModeratorPersona>;policy?: Partial<PolicyConfig>} | null {
  if (!isRecord(value) || Object.keys(value).some(key => key !== 'persona' && key !== 'policy')) return null;
  if (value.persona === undefined && value.policy === undefined) return null;
  if (value.persona !== undefined && !isPersonaPatch(value.persona)) return null;
  if (value.policy !== undefined && !isPolicyPatch(value.policy)) return null;
  return {persona:value.persona,policy:value.policy};
}

/**
 * #317: settings saved before the intent list was fixed can hold rules for labels the model is
 * no longer offered. Those labels now read as 'other', so such a rule can never match: drop it.
 */
export function withoutRetiredRuleIntents(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.policy) || !Array.isArray(value.policy.rules)) return value;
  const rules: unknown[] = value.policy.rules.filter((item: unknown) =>
    !isRecord(item) || (typeof item.intent === 'string' && POLICY_RULE_INTENTS.includes(item.intent)));
  return { ...value, policy: { ...value.policy, rules } };
}
