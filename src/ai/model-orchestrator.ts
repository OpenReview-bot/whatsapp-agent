/**
 * Model Orchestrator
 *
 * Lightweight, zero-overhead orchestrator that decides which provider model
 * should handle each incoming message based on modality, complexity, risk,
 * tool availability, and persona defaults.
 *
 * Inspired by role-based stage assignment (paper-orchestra), intent-driven
 * dispatching (multi-agent-orchestration), and capability-matched routing
 * with fallback guardrails (agent-orchestrator).
 */

import type { ChatMessage, ModelRoutingTrace } from '../domain/types';
import type { RoutingDecision } from './model-router';
import type { LlmProvider } from './providers/llm-provider';
import { geminiThinkingLevelFor, resolveGeminiModelChain, resolveGeminiProviderModels } from './providers/gemini-models';

/**
 * #258: model selection resolves through the active provider's bundle (roles,
 * thinking levels, fallback chains) instead of Gemini model names. The
 * default selection is Gemini's, so existing callers and tests see identical
 * decisions; the moderator passes its provider.
 */
export type OrchestratorModels = Pick<LlmProvider, 'models' | 'thinkingLevelFor' | 'fallbackChainFor'>;

export const GEMINI_ORCHESTRATOR_MODELS: OrchestratorModels = {
  models: resolveGeminiProviderModels(process.env),
  thinkingLevelFor: geminiThinkingLevelFor,
  fallbackChainFor: (preferredModel, ...extraFallbacks) => resolveGeminiModelChain(preferredModel, ...extraFallbacks),
};

export type OrchestratorRole =
  | 'fast_responder'
  | 'multimodal_specialist'
  | 'balanced_workhorse'
  | 'deep_reasoner';

export type OrchestratorTier = 'trivial' | 'standard' | 'complex';

export interface OrchestrationInput {
  message: Pick<ChatMessage, 'text' | 'type' | 'transcription' | 'mediaUrl' | 'mediaBuffer'>;
  historyLength?: number;
  personaModel?: string;
  hasExternalTools?: boolean;
  /** Optional external Jev routing decision; honored when not bypassed. */
  jevDecision?: RoutingDecision;
}

export interface OrchestrationDecision {
  selectedModel: string;
  tier: OrchestratorTier;
  role: OrchestratorRole;
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
  fallbackChain: string[];
  confidence: number;
  latencyMs: number;
  reason: string;
  source: 'orchestrator' | 'jev_external';
}

const TRIVIAL_PATTERN =
  /^(?:[\p{Emoji}\s!?.،]+|(?:hi|hello|hey|ok|okay|thanks|thank you|thx|bye|good morning|good evening|yes|no|sure|cool|great|اهلا|أهلا|اهلاً|أهلاً|مرحبا|مرحباً|هاي|هلو|السلام عليكم|وعليكم السلام|صباح الخير|مساء الخير|ازيك|إزيك|عامل ايه|أخبارك|شكرا|شكراً|تسلم|تمام|ماشي|حاضر|نعم|لا|اوكي|أوكي|طيب|ممتاز|يعطيك العافية)[\p{Emoji}\s!?.،]*)$/iu;

const HIGH_STAKES_PATTERN =
  /(?:refund|chargeback|dispute|complaint|lawyer|sue|scam|fraud|cancel.*subscription|angry|terrible|worst|contract|invoice|payment.*failed|double.*charged|استرجاع|استرداد|شكوى|مشكلة|حماية المستهلك|نصب|احتيال|تهديد|محامي|خصم.*مرتين|اتخصم.*مرتين|الغاء|إلغاء|عقد|فاتورة|دفع|مبلغ|تعويض|سيئ|سيئة|زفت|محدش بيرد)/iu;

const ANALYTICAL_TOOL_PATTERN =
  /(?:compare|analyze|explain why|step by step|architecture|calculate|schedule|book|order status|ticket|check.*order|قارن|حلل|اشرح|احسب|تفاصيل|مقارنة|جدول|حجز|متابعة الطلب|تذكرة)/iu;

/** Strips invisible directional/zero-width marks common in WhatsApp RTL/forwarded text. */
function normalizeInvisibleChars(text: string): string {
  return text.replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, '').trim();
}

function mapThinkingLevel(selection: OrchestratorModels, model: string, tier: OrchestratorTier): 'LOW' | 'MEDIUM' | 'HIGH' | undefined {
  return selection.thinkingLevelFor(model, tier);
}

function stripRoutingSuffix(reason: string): string {
  const match = /\b(?:escalated|routed|fast-pathed) to [^\s]+$/.exec(reason);
  if (!match) return reason;
  let end = match.index;
  while (end > 0 && (reason[end - 1] === ' ' || reason[end - 1] === '\t')) end--;
  if (end > 0 && reason[end - 1] === ';') end--;
  return reason.slice(0, end);
}

/**
 * Routes an inbound turn. The tier, role and reason still describe the turn (and set the
 * thinking level), but the model is always the one the owner chose in Settings: one unified
 * model answers customers, the team and the CEO alike.
 */
export function orchestrateModel(input: OrchestrationInput, selection: OrchestratorModels = GEMINI_ORCHESTRATOR_MODELS): OrchestrationDecision {
  const personaModel = input.personaModel?.trim() || selection.models.defaultModel;
  const routed = classifyTurn(input, personaModel, selection);
  if (routed.selectedModel === personaModel) return routed;
  return {
    ...routed,
    selectedModel: personaModel,
    thinkingLevel: mapThinkingLevel(selection, personaModel, routed.tier),
    fallbackChain: selection.fallbackChainFor(personaModel, selection.models.envFallbackModels),
    // The signal that classified the turn stays; the model it would once have picked does not.
    reason: `${stripRoutingSuffix(routed.reason)}; answered by the Settings model ${personaModel}`,
  };
}

function classifyTurn(input: OrchestrationInput, personaModel: string, selection: OrchestratorModels): OrchestrationDecision {
  const roles = selection.models.roles;
  const start = performance.now();

  // 1. Honor explicit external Jev decision when active (not bypassed)
  if (input.jevDecision && !input.jevDecision.bypassed) {
    const selected = input.jevDecision.selectedModel || personaModel;
    const tier = input.jevDecision.tier;
    const role: OrchestratorRole =
      tier === 'complex' ? 'deep_reasoner' : tier === 'trivial' ? 'fast_responder' : 'balanced_workhorse';

    return {
      selectedModel: selected,
      tier,
      role,
      thinkingLevel: mapThinkingLevel(selection, selected, tier),
      fallbackChain: selection.fallbackChainFor(selected, selection.models.envFallbackModels, personaModel),
      confidence: input.jevDecision.confidence,
      latencyMs: input.jevDecision.routerLatencyMs,
      reason: input.jevDecision.reason,
      source: 'jev_external'
    };
  }

  const text = normalizeInvisibleChars(input.message.text || input.message.transcription || '');
  const msgType = input.message.type;
  const historyLen = input.historyLength ?? 0;

  // 2. Modality-driven routing (images, video, documents, or untranscribed audio)
  if (
    msgType === 'image' ||
    msgType === 'video' ||
    msgType === 'document' ||
    (msgType === 'audio' && !input.message.transcription)
  ) {
    const selected: string = msgType === 'document' && text.length > 300 ? roles.balancedWorkhorse : roles.multimodalSpecialist;
    const tier: OrchestratorTier = selected === roles.balancedWorkhorse ? 'complex' : 'standard';
    return {
      selectedModel: selected,
      tier,
      role: 'multimodal_specialist',
      thinkingLevel: mapThinkingLevel(selection, selected, tier),
      fallbackChain: selection.fallbackChainFor(selected, selection.models.envFallbackModels, personaModel),
      confidence: 0.92,
      latencyMs: Math.round(performance.now() - start),
      reason: `Multimodal ${msgType} payload routed to ${selected}`,
      source: 'orchestrator'
    };
  }

  // 3. High-stakes, dispute, financial, or complex multi-step reasoning -> deep reasoner role
  if (HIGH_STAKES_PATTERN.test(text)) {
    const selected: string = roles.deepReasoner;
    return {
      selectedModel: selected,
      tier: 'complex',
      role: 'deep_reasoner',
      thinkingLevel: 'HIGH',
      fallbackChain: selection.fallbackChainFor(selected, selection.models.envFallbackModels, personaModel),
      confidence: 0.91,
      latencyMs: Math.round(performance.now() - start),
      reason: `High-stakes or dispute signals detected; escalated to ${selected}`,
      source: 'orchestrator'
    };
  }

  if (
    text.length > 500 ||
    (input.hasExternalTools && ANALYTICAL_TOOL_PATTERN.test(text)) ||
    (historyLen > 15 && /[?؟]/.test(text) && text.length > 80)
  ) {
    const selected: string = personaModel === roles.deepReasoner ? roles.deepReasoner : roles.balancedWorkhorse;
    return {
      selectedModel: selected,
      tier: 'complex',
      role: 'deep_reasoner',
      thinkingLevel: mapThinkingLevel(selection, selected, 'complex'),
      fallbackChain: selection.fallbackChainFor(selected, selection.models.envFallbackModels, personaModel),
      confidence: 0.86,
      latencyMs: Math.round(performance.now() - start),
      reason: `Complex/tool-heavy turn routed to ${selected}`,
      source: 'orchestrator'
    };
  }

  // 4. Trivial greetings, acknowledgements, and short reactions -> fast responder role
  if (!input.hasExternalTools && text.length > 0 && text.length <= 48 && TRIVIAL_PATTERN.test(text)) {
    const selected: string = roles.fastResponder;
    return {
      selectedModel: selected,
      tier: 'trivial',
      role: 'fast_responder',
      thinkingLevel: 'LOW',
      fallbackChain: selection.fallbackChainFor(selected, selection.models.envFallbackModels, personaModel),
      confidence: 0.94,
      latencyMs: Math.round(performance.now() - start),
      reason: `Short greeting or acknowledgement fast-pathed to ${selected}`,
      source: 'orchestrator'
    };
  }

  // 5. Standard turn -> configured persona model (the provider default when unset)
  const selected: string = personaModel;
  return {
    selectedModel: selected,
    tier: 'standard',
    role: 'balanced_workhorse',
    thinkingLevel: mapThinkingLevel(selection, selected, 'standard'),
    fallbackChain: selection.fallbackChainFor(selected, selection.models.envFallbackModels),
    confidence: 0.85,
    latencyMs: Math.round(performance.now() - start),
    reason: `Standard conversational turn routed to ${selected}`,
    source: 'orchestrator'
  };
}

/** Converts an OrchestrationDecision into the standard ModelRoutingTrace persisted on decisions/drafts. */
/**
 * #458 slice 3: apply an owner-approved router tier preference to a
 * routing decision. Only the tier (and its thinking level) moves; the
 * Settings model and fallback chain stay exactly as orchestrated.
 */
export function withRouterTier(decision: OrchestrationDecision, tier: OrchestratorTier, selection: OrchestratorModels = GEMINI_ORCHESTRATOR_MODELS): OrchestrationDecision {
  if (decision.tier === tier) return decision;
  return {
    ...decision,
    tier,
    thinkingLevel: mapThinkingLevel(selection, decision.selectedModel, tier),
    reason: `${decision.reason}; tier set to ${tier} by an owner-approved router lesson`,
  };
}

export function toRoutingTrace(decision: OrchestrationDecision): ModelRoutingTrace {
  return {
    selectedModel: decision.selectedModel,
    tier: decision.tier,
    confidence: decision.confidence,
    routerLatencyMs: decision.latencyMs,
    reason: decision.reason,
    bypassed: false
  };
}
