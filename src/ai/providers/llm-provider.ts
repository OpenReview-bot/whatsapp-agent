import { readProviderError } from '../provider-resilience';

/**
 * #258: the provider-neutral LLM seam.
 *
 * Every model consumer in the runtime talks to an `LlmProvider`, never to a
 * vendor client. Messages, tool calls, structured output, usage and errors
 * cross this boundary in neutral shapes; each adapter translates to and from
 * its vendor's wire format at the edge (see `gemini-provider.ts`). Callers ask
 * for capabilities (`groundedSearch`, `toolCalling`, ...) instead of assuming
 * vendor features, and an adapter that lacks a requested capability refuses
 * with `LlmCapabilityError` rather than answering without it.
 *
 * The moderator's decision contract is deliberately outside this seam:
 * providers return text and tool calls, and `parseModeratorDecision` remains
 * the one canonical parser of turn output.
 *
 * No call site streams today, so the interface has no streaming method; it
 * lands with the first consumer that needs one.
 */

export type LlmRole = 'user' | 'assistant' | 'system';

export type LlmContentPart =
  | { type: 'text'; text: string }
  | { type: 'media'; mimeType: string; data: string }
  | { type: 'toolCall'; name: string; args: Record<string, unknown>; providerSignature?: string }
  | { type: 'toolResult'; name: string; result: unknown };

export interface LlmMessage {
  role: LlmRole;
  parts: LlmContentPart[];
}

/** One plain-text user turn, the shape most call sites build. */
export function userTextMessage(text: string): LlmMessage {
  return { role: 'user', parts: [{ type: 'text', text }] };
}

export interface LlmToolCall {
  name: string;
  args: Record<string, unknown>;
  /**
   * Opaque per-call signature some providers attach to a tool call. The
   * assistant turn sent back in history must carry it on the same call, or
   * the provider rejects the request; `toolCallTurn` preserves it.
   */
  providerSignature?: string;
}

/** The assistant turn to put back in history for these calls, signatures included. */
export function toolCallTurn(calls: readonly LlmToolCall[]): LlmMessage {
  return {
    role: 'assistant',
    parts: calls.map((call): LlmContentPart => {
      const part: LlmContentPart = { type: 'toolCall', name: call.name, args: call.args };
      if (call.providerSignature) part.providerSignature = call.providerSignature;
      return part;
    }),
  };
}

export interface LlmToolDeclaration {
  name: string;
  description: string;
  parameters?: unknown;
}

export interface LlmThinkingConfig {
  level?: 'HIGH' | 'LOW' | 'MEDIUM';
  budget?: number;
}

export interface LlmToolChoice {
  mode: 'auto' | 'any';
  allowedToolNames?: string[];
}

export interface LlmGenerateOptions {
  model?: string;
  systemInstruction?: string;
  temperature?: number;
  maxOutputTokens?: number;
  responseMimeType?: string;
  responseSchema?: Record<string, unknown>;
  tools?: LlmToolDeclaration[];
  toolChoice?: LlmToolChoice;
  groundedSearch?: boolean;
  /** End-to-end deadline (ms) shared with the provider resilience layer. */
  deadlineMs?: number;
  signal?: AbortSignal;
  thinking?: LlmThinkingConfig;
  /**
   * Pinned single-shot generation (#258 slice 4, the draft slot): the
   * adapter must call `model` verbatim — no Settings unified-model
   * override, no internal fallback to another model — and report the
   * model that actually answered in `LlmGenerateResult.modelId`. Requires
   * the `draftGeneration` capability and an explicit `model`; an adapter
   * that cannot honor the pin refuses instead of substituting.
   */
  exactModel?: boolean;
}

export interface LlmUsage {
  promptTokens?: number;
  candidatesTokens?: number;
}

export interface LlmGroundingCitation {
  uri?: string;
  title?: string;
}

export interface LlmGenerateResult {
  text: string;
  toolCalls: LlmToolCall[];
  usage?: LlmUsage;
  /**
   * The model identity the provider reports for this response (Gemini
   * `modelVersion`, OpenAI-compatible `model`, Claude `model`). Absent when
   * the provider does not report one; pinned callers fail closed on absence
   * rather than assuming the requested model answered.
   */
  modelId?: string;
  /** Present when the provider returned grounding metadata for a grounded request. */
  grounding?: { citations: LlmGroundingCitation[] };
}

export interface LlmCapabilities {
  toolCalling: boolean;
  jsonSchema: boolean;
  multimodal: boolean;
  groundedSearch: boolean;
  thinking: boolean;
  /**
   * Accepts audio media parts for transcription (#258 slice 3). Distinct
   * from `multimodal`: image-capable providers (OpenAI-compatible, Claude)
   * still cannot take WhatsApp audio, and the transcription slot derives
   * its availability from this flag instead of guessing.
   */
  audioTranscription: boolean;
  /**
   * Honors `exactModel` pinned single-shot generation and reports the
   * answering model identity (#258 slice 4). The draft slot derives its
   * provider-backed availability from this flag.
   */
  draftGeneration: boolean;
}

export type LlmCapability = keyof LlmCapabilities;

export class LlmCapabilityError extends Error {
  readonly provider: string;
  readonly capability: LlmCapability;
  constructor(provider: string, capability: LlmCapability) {
    super(`LLM provider '${provider}' does not support the '${capability}' capability this call requires`);
    this.name = 'LlmCapabilityError';
    this.provider = provider;
    this.capability = capability;
  }
}

/**
 * Fail-closed capability gate every adapter runs before generating: a request
 * for a capability the provider lacks is refused, never silently degraded.
 */
export function assertLlmCapabilities(
  provider: string,
  capabilities: LlmCapabilities,
  messages: readonly LlmMessage[],
  options: LlmGenerateOptions,
): void {
  if (options.exactModel && !capabilities.draftGeneration) throw new LlmCapabilityError(provider, 'draftGeneration');
  if (options.exactModel && !options.model?.trim()) throw new Error(`LLM provider '${provider}' cannot honor exactModel without an explicit model to pin`);
  if (options.groundedSearch && !capabilities.groundedSearch) throw new LlmCapabilityError(provider, 'groundedSearch');
  if (options.tools?.length && !capabilities.toolCalling) throw new LlmCapabilityError(provider, 'toolCalling');
  if (options.responseSchema && !capabilities.jsonSchema) throw new LlmCapabilityError(provider, 'jsonSchema');
  if (options.thinking && !capabilities.thinking) throw new LlmCapabilityError(provider, 'thinking');
  if (!capabilities.multimodal && messages.some((m) => m.parts.some((p) => p.type === 'media'))) {
    throw new LlmCapabilityError(provider, 'multimodal');
  }
  if (!capabilities.audioTranscription && messages.some((m) => m.parts.some((p) => p.type === 'media' && p.mimeType.toLowerCase().startsWith('audio/')))) {
    throw new LlmCapabilityError(provider, 'audioTranscription');
  }
}

export type LlmModelTier = 'trivial' | 'standard' | 'complex';

export interface LlmModelRoles {
  fastResponder: string;
  multimodalSpecialist: string;
  balancedWorkhorse: string;
  deepReasoner: string;
}

export interface LlmModelDescriptor {
  id: string;
  name: string;
  generation: number;
  tier: 'flagship' | 'frontier' | 'workhorse' | 'multimodal' | 'legacy';
  description: string;
  recommendedRole: string;
  defaultThinkingLevel?: 'HIGH' | 'MEDIUM' | 'LOW';
}

/** Named model slots call sites resolve through the provider instead of hard-coding vendor model names. */
export type LlmModelPurpose =
  | 'transcription'
  | 'transcriptionFallback'
  | 'reflection'
  | 'reflectionFallback'
  | 'fold'
  | 'planner'
  | 'groundedSearch'
  | 'sales'
  | 'proposal'
  | 'voiceDesign'
  | 'fablePatch';

export interface LlmContextProfile {
  name: string;
  limitTokens: number;
  targetContextBudget: number;
  softPruneThresholdRatio: number;
  strongPruneThresholdRatio: number;
  minRecentMessages: number;
  maxRecentMessages: number;
}

export interface LlmProviderModels {
  defaultModel: string;
  /** Model used when routing fails open. */
  bypassModel: string;
  tiers: Readonly<Record<LlmModelTier, string>>;
  roles: Readonly<LlmModelRoles>;
  catalog: readonly LlmModelDescriptor[];
  purposes: Readonly<Record<LlmModelPurpose, string>>;
  /** Models a generated Fable-Patch may select for the persona. */
  patchModels: readonly string[];
  /** Operator-configured extra fallback models (comma list), when the provider env sets any. */
  envFallbackModels?: string;
  /** Per-model context-window budgeting profiles, keyed by model id substring. */
  contextProfiles: Readonly<Record<string, LlmContextProfile>>;
}

/** Dedupes a primary model plus comma-list/array fallbacks into one ordered chain. */
export function parseLlmModelChain(primary: string, ...fallbacks: Array<string | string[] | undefined>): string[] {
  const all: string[] = [primary];
  for (const item of fallbacks) {
    if (!item) continue;
    if (Array.isArray(item)) {
      all.push(...item);
    } else {
      all.push(...item.split(','));
    }
  }
  return [...new Set(all.map((m) => m.trim()).filter((m) => m.length > 0))];
}

/**
 * Every model id a provider bundle names: catalog, tiers, roles, purposes,
 * patch models, defaults and operator fallbacks. Settings validation and
 * unified-model guards resolve against this set so a model from another
 * provider's era is never sent to the active provider unnoticed.
 */
export function llmKnownModelIds(models: LlmProviderModels): string[] {
  return parseLlmModelChain(models.defaultModel, [
    models.bypassModel,
    ...Object.values(models.tiers),
    ...Object.values(models.roles),
    ...Object.values(models.purposes),
    ...models.patchModels,
    ...models.catalog.map((model) => model.id),
  ], models.envFallbackModels);
}

export interface LlmProvider {
  readonly id: string;
  readonly capabilities: LlmCapabilities;
  readonly models: LlmProviderModels;
  /**
   * Whether a provider credential is configured at all (#459 publish-gate
   * fact; no network probe). Adapters whose construction already fails
   * closed on missing credentials may omit it.
   */
  isConfigured?(): boolean;
  generate(messages: LlmMessage[], options?: LlmGenerateOptions): Promise<LlmGenerateResult>;
  /**
   * Ordered model chain for fail-closed fallback: the preferred model first,
   * then any caller-supplied fallbacks, then the provider's resilient chain.
   * Auth failures never switch models; `executeWithModelFallback` enforces it.
   */
  fallbackChainFor(preferredModel?: string, ...extraFallbacks: Array<string | string[] | undefined>): string[];
  /** Thinking level for a model at a routing tier, when the model supports thinking. */
  thinkingLevelFor(model: string, tier: LlmModelTier): 'LOW' | 'MEDIUM' | 'HIGH' | undefined;
  /**
   * Makes the owner's Settings model the only text model: every generate call
   * uses what `resolver` returns (when it returns a model).
   */
  setUnifiedModel(resolver: () => string | undefined): void;
  /**
   * Optional adapter hook: rewrite a tool's JSON Schema into the subset the
   * provider accepts. Adapters without schema restrictions omit it and the
   * schema crosses unchanged.
   */
  sanitizeToolParameters?(parameters: unknown): Record<string, unknown>;
}

/**
 * Neutral error taxonomy over any adapter's failures. `auth` is terminal and
 * never switches models (house rule); `transient` may retry or switch;
 * `model_not_found` switches models; `aborted` is caller cancellation.
 */
export type LlmErrorClass = 'auth' | 'transient' | 'model_not_found' | 'aborted' | 'terminal';

export function classifyLlmError(error: unknown): LlmErrorClass {
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'ProviderAbortedError' || error.name === 'TimeoutError')) {
    return 'aborted';
  }
  const { status, message } = readProviderError(error);
  if (status === 401 || status === 403 || /PERMISSION_DENIED|UNAUTHENTICATED|API_KEY_INVALID/i.test(message)) {
    return 'auth';
  }
  if (status === 404 || /model (?:was )?not found|model does not exist|model.*not found/i.test(message)) {
    return 'model_not_found';
  }
  if (
    status === 429 || [500, 502, 503, 504].includes(status) ||
    /\b429\b|\b500\b|\b502\b|\b503\b|\b504\b|RESOURCE_EXHAUSTED|quota exceeded|rate.?limit|UNAVAILABLE|high demand|overloaded|temporarily unavailable/i.test(message)
  ) {
    return 'transient';
  }
  return 'terminal';
}
