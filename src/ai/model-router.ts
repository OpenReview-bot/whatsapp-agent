import { isRecord } from './response-validation';

/**
 * Jev Intelligent Model Router
 *
 * Optional TypeSafe System One classification before Gemini inference.
 * Separately evaluates reasoning complexity and consequential action risk.
 */

import { scrubCredentials } from '../domain/learning-memory';
import { logEvent } from '../observability/safe-log';

export type RouterTier = 'trivial' | 'standard' | 'complex';
export type GeminiModelName = string;

export const GEMINI_4_MODELS = [
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-flash',
  'gemini-4-pro'
] as const;

export type Gemini4ModelName = typeof GEMINI_4_MODELS[number];

export interface GeminiModelDescriptor {
  id: string;
  name: string;
  generation: 4 | 3;
  tier: 'flagship' | 'frontier' | 'workhorse' | 'multimodal' | 'legacy';
  description: string;
  recommendedRole: string;
  defaultThinkingLevel?: 'HIGH' | 'MEDIUM' | 'LOW';
}

export const SUPPORTED_GEMINI_MODELS: readonly GeminiModelDescriptor[] = [
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    generation: 4,
    tier: 'flagship',
    description: 'Flagship frontier model for deep reasoning, multi-step logic, complex architectures, and advanced problem-solving.',
    recommendedRole: 'Deep reasoning, dispute resolution, architecture, advanced math & logic',
    defaultThinkingLevel: 'HIGH'
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    generation: 4,
    tier: 'frontier',
    description: 'Balanced frontier workhorse for software engineering, long-document context, and complex conversation moderation.',
    recommendedRole: 'Primary agent persona, complex inquiries, long conversation context',
    defaultThinkingLevel: 'MEDIUM'
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    generation: 4,
    tier: 'workhorse',
    description: 'High-speed execution model built for rapid agentic workflows, low latency, and efficient high-frequency turns.',
    recommendedRole: 'Fast agent turns, standard inquiries, high-throughput routing',
    defaultThinkingLevel: 'LOW'
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    generation: 4,
    tier: 'multimodal',
    description: 'Low-latency multimodal execution engine designed for high-performance vision, document, and audio workflows.',
    recommendedRole: 'Multimodal analysis, audio transcription, image inspection'
  },
  {
    id: 'gemini-4-flash',
    name: 'Gemini 4 Flash',
    generation: 4,
    tier: 'workhorse',
    description: 'Optimized high-speed execution tier for fast everyday interactions.',
    recommendedRole: 'General fast execution'
  },
  {
    id: 'gemini-4-pro',
    name: 'Gemini 4 Pro',
    generation: 4,
    tier: 'frontier',
    description: 'Advanced pro tier for enterprise reasoning and complex conversational workflows.',
    recommendedRole: 'Enterprise reasoning & compliance'
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    generation: 3,
    tier: 'legacy',
    description: 'Fast standard model from previous generation.',
    recommendedRole: 'Legacy fallback & high-speed backup'
  },
  {
    id: 'gemini-3.1-pro',
    name: 'Gemini 3.1 Pro',
    generation: 3,
    tier: 'legacy',
    description: 'Capable reasoning model from previous generation.',
    recommendedRole: 'Legacy reasoning backup'
  }
];

export function isGemini4Model(model: string): boolean {
  return model.startsWith('gemini-4') || (GEMINI_4_MODELS as readonly string[]).includes(model);
}

export interface RoutingDecision {
  selectedModel: GeminiModelName;
  tier: RouterTier;
  confidence: number;
  routerLatencyMs: number;
  reason: string;
  bypassed?: boolean;
}

export interface JevRouteRequest {
  message: string;
  threadContext?: string[];
  senderName?: string;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  confidenceThreshold?: number;
  enabled?: boolean;
  fetchFn?: typeof fetch;
  externalRoutingAllowed?: boolean;
}

export const ROUTER_MODEL_MAP: Record<RouterTier, GeminiModelName> = {
  trivial: process.env.GEMINI_ROUTER_TRIVIAL_MODEL || 'gemini-3.8-flash',
  standard: process.env.GEMINI_ROUTER_STANDARD_MODEL || 'gemini-3.8-flash',
  complex: process.env.GEMINI_ROUTER_COMPLEX_MODEL || 'gemini-4-argon',
};

export const DEFAULT_JEV_BASE_URL = 'https://api.typesafe.ai/v1';
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.75;
export const DEFAULT_ROUTER_TIMEOUT_MS = 800;
export const DEFAULT_BYPASS_MODEL: GeminiModelName = 'gemini-3.8-flash';

type ChoiceResult<T extends string> = { choice: T; confidence: number };

function parseChoice<T extends string>(
  answers: Record<string, unknown>,
  key: string,
  choices: readonly T[]
): ChoiceResult<T> {
  const value = answers[key];
  if (!isRecord(value)) {
    throw new Error(`Invalid TypeSafe response: missing ${key}`);
  }
  const answer = value;
  const choice = choices.find((candidate) => candidate === answer.choice);
  if (answer.type !== 'choice' ||
      choice === undefined ||
      typeof answer.confidence !== 'number' || !Number.isFinite(answer.confidence) ||
      answer.confidence < 0 || answer.confidence > 1) {
    throw new Error(`Invalid TypeSafe response: malformed ${key}`);
  }

  const probabilities = answer.probabilities;
  if (!probabilities || typeof probabilities !== 'object' || Array.isArray(probabilities)) {
    throw new Error(`Invalid TypeSafe response: missing ${key} probabilities`);
  }
  const entries = Object.entries(probabilities);
  if (entries.length !== choices.length ||
      !entries.every(([name, probability]) =>
        choices.some((candidate) => candidate === name) && typeof probability === 'number' &&
        Number.isFinite(probability) && probability >= 0 && probability <= 1)) {
    throw new Error(`Invalid TypeSafe response: malformed ${key} probabilities`);
  }
  return { choice, confidence: answer.confidence };
}

/**
 * Parse the documented System One answers contract. Never synthesize confidence.
 */
export function parseJevResponse(
  data: unknown,
  latencyMs: number,
  confidenceThreshold: number
): RoutingDecision {
  const answers = isRecord(data) ? data.answers : undefined;
  if (!isRecord(answers)) {
    throw new Error('Invalid TypeSafe response: missing answers');
  }

  const reasoning = parseChoice(answers, 'route', ['trivial', 'standard', 'complex'] as const);
  const risk = parseChoice(answers, 'action_risk', ['routine', 'consequential'] as const);

  if (risk.choice === 'consequential' || risk.confidence < confidenceThreshold) {
    return {
      selectedModel: ROUTER_MODEL_MAP.complex,
      tier: 'complex',
      confidence: risk.confidence,
      routerLatencyMs: latencyMs,
      reason: risk.choice === 'consequential'
        ? 'Consequential action requires stronger reasoning'
        : 'Uncertain action risk requires stronger reasoning',
      bypassed: false
    };
  }

  if (reasoning.confidence < confidenceThreshold) {
    return {
      selectedModel: DEFAULT_BYPASS_MODEL,
      tier: 'standard',
      confidence: reasoning.confidence,
      routerLatencyMs: latencyMs,
      reason: `Low confidence override to standard (score ${reasoning.confidence.toFixed(2)} < threshold ${confidenceThreshold})`,
      bypassed: false
    };
  }

  return {
    selectedModel: ROUTER_MODEL_MAP[reasoning.choice],
    tier: reasoning.choice,
    confidence: reasoning.confidence,
    routerLatencyMs: latencyMs,
    reason: `Classified as ${reasoning.choice} by Jev (${Math.round(reasoning.confidence * 100)}% confidence)`,
    bypassed: false
  };
}

const MAX_RECURSION_DEPTH = 32;

/** Maps Arabic-Indic (U+0660-0669) and Extended Arabic-Indic (U+06F0-06F9) digits to ASCII. */
export function normalizeDigits(value: string, depth = 0): string {
  if (depth > MAX_RECURSION_DEPTH) return value;
  return value.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (d) => String(((d.codePointAt(0) ?? 0) & 0xF)));
}

/** #456: scrubbed last-message payload shared by every fast-decision task (data minimization). */
export function scrubRoutingState(message: string): string {
  // Normalize digits first so labeled OTPs written in Arabic-Indic digits match the ASCII credential patterns.
  return scrubCredentials(normalizeDigits(message))
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[REDACTED_EMAIL]')
    .replace(/https?:\/\/\S+/gi, '[REDACTED_URL]')
    .replace(/(?<!\w)\+?\d[\d\s().-]{7,}\d(?!\w)/g, '[REDACTED_PHONE]')
    .slice(0, 1000);
}

/** #456: reason classes for a Jev call that produced no verdict. Only the class is ever recorded. */
export type JevFailureReason =
  | 'not_configured'
  | 'invalid_config'
  | 'empty_content'
  | 'invalid_endpoint'
  | 'http_error'
  | 'timeout'
  | 'invalid_response'
  | 'router_error';

export class JevCallError extends Error {
  readonly latencyMs: number;
  constructor(readonly reason: JevFailureReason, message: string, latencyMs = 0) {
    super(message);
    this.name = 'JevCallError';
    this.latencyMs = latencyMs;
  }
}

/** #456: Jev may leave the box only with a credential, the router enabled, and external routing opted in. */
export function isJevConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.TYPESAFE_API_KEY) && env.JEV_ROUTER_ENABLED !== 'false' && env.JEV_EXTERNAL_ROUTING_ALLOWED === 'true';
}

interface JevCallConfig {
  apiKey: string;
  threshold: number;
  timeoutMs: number;
  endpoint: string;
  fetchImpl: typeof fetch;
  state: string;
}

function resolveJevCallConfig(input: JevRouteRequest): JevCallConfig {
  const apiKey = input.apiKey ?? process.env.TYPESAFE_API_KEY;
  const enabled = input.enabled ?? (process.env.JEV_ROUTER_ENABLED !== 'false' && Boolean(apiKey));
  const externalRoutingAllowed = input.externalRoutingAllowed ?? (process.env.JEV_EXTERNAL_ROUTING_ALLOWED === 'true');
  if (!enabled || !apiKey || !externalRoutingAllowed) {
    throw new JevCallError('not_configured', 'Jev router bypassed (disabled, missing configuration, or external routing not permitted)');
  }
  const threshold = input.confidenceThreshold ?? (
    process.env.JEV_CONFIDENCE_THRESHOLD
      ? Number(process.env.JEV_CONFIDENCE_THRESHOLD)
      : DEFAULT_CONFIDENCE_THRESHOLD
  );
  const timeoutMs = input.timeoutMs ?? (
    process.env.JEV_ROUTER_TIMEOUT_MS
      ? Number(process.env.JEV_ROUTER_TIMEOUT_MS)
      : DEFAULT_ROUTER_TIMEOUT_MS
  );
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new JevCallError('invalid_config', 'Invalid optional router configuration');
  }
  const state = scrubRoutingState(input.message || '');
  if (!state.trim()) {
    throw new JevCallError('empty_content', 'No usable routing content after screening');
  }
  const baseUrl = input.baseUrl ?? process.env.TYPESAFE_BASE_URL ?? DEFAULT_JEV_BASE_URL;
  const endpoint = baseUrl.endsWith('/systemone') ? baseUrl : `${baseUrl.replace(/\/+$/, '')}/systemone`;
  const parsedEndpoint = URL.canParse(endpoint) ? new URL(endpoint) : null;
  if (!parsedEndpoint || parsedEndpoint.protocol !== 'https:' ||
      parsedEndpoint.username || parsedEndpoint.password) {
    throw new JevCallError('invalid_endpoint', 'Optional router endpoint must use HTTPS');
  }
  return { apiKey, threshold, timeoutMs, endpoint, fetchImpl: input.fetchFn ?? globalThis.fetch, state };
}

async function callJevQuestions(
  input: JevRouteRequest,
  questions: Record<string, { type: 'choice'; instructions: string; criteria: Record<string, string> }>
): Promise<{ answers: Record<string, unknown>; latencyMs: number; threshold: number }> {
  const config = resolveJevCallConfig(input);
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  let res: Response;
  try {
    res = await config.fetchImpl(config.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`,
        'User-Agent': 'whatsapp-agent-jev-router/1.0'
      },
      body: JSON.stringify({ model: 'jev-latest', state: config.state, questions }),
      signal: AbortSignal.timeout(config.timeoutMs)
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new JevCallError(timedOut ? 'timeout' : 'router_error', 'Router exception', elapsed());
  }
  const latencyMs = elapsed();
  if (!res.ok) {
    logEvent('warn', 'router_classifier_http_error', { status: res.status, fallbackModel: DEFAULT_BYPASS_MODEL });
    throw new JevCallError('http_error', `Router HTTP error ${res.status}`, latencyMs);
  }
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new JevCallError('invalid_response', 'Invalid TypeSafe response: unparseable body', latencyMs);
  }
  const answers = isRecord(data) ? data.answers : undefined;
  if (!isRecord(answers)) {
    throw new JevCallError('invalid_response', 'Invalid TypeSafe response: missing answers', latencyMs);
  }
  return { answers, latencyMs, threshold: config.threshold };
}

/**
 * #456: strict model-route call for the fast-decision lifecycle. Throws JevCallError with a
 * reason class instead of failing open, so the runner can record a coverage trace.
 */
export async function callJevModelRoute(input: JevRouteRequest): Promise<RoutingDecision> {
  const { answers, latencyMs, threshold } = await callJevQuestions(input, {
    route: {
      type: 'choice',
      instructions: 'Classify the reasoning complexity of this customer turn.',
      criteria: {
        trivial: 'Greeting, acknowledgment, or simple courtesy with no requested action',
        standard: 'Ordinary questions, prices, availability, or scheduling requiring routine answers',
        complex: 'Intricate inquiry or ambiguous reasoning requiring multi-step analysis'
      }
    },
    action_risk: {
      type: 'choice',
      instructions: 'Does responding require a consequential business decision, authorization, refund, commitment, or sensitive action?',
      criteria: {
        routine: 'Information-only reply without financial or operational commitment',
        consequential: 'Financial/refund action, disputed transaction, binding commitment, personal data disclosure, or account change'
      }
    }
  });
  try {
    return parseJevResponse({ answers }, latencyMs, threshold);
  } catch (err) {
    throw new JevCallError('invalid_response', err instanceof Error ? err.message : 'Invalid TypeSafe response', latencyMs);
  }
}

export interface JevChoiceRequest extends JevRouteRequest {
  questionId: string;
  instructions: string;
  criteria: Record<string, string>;
}

export interface JevChoiceResult {
  choice: string;
  confidence: number;
  latencyMs: number;
}

/** #456: one strict choice question for a fast-decision signal task. Throws JevCallError. */
export async function askJevChoice(input: JevChoiceRequest): Promise<JevChoiceResult> {
  const choices = Object.keys(input.criteria);
  if (choices.length < 2 || choices.length > 8 || !/^[a-z][a-z0-9_]{0,63}$/.test(input.questionId)) {
    throw new JevCallError('invalid_config', 'Invalid fast-decision choice question');
  }
  const { answers, latencyMs } = await callJevQuestions(input, {
    [input.questionId]: { type: 'choice', instructions: input.instructions, criteria: input.criteria }
  });
  try {
    const parsed = parseChoice(answers, input.questionId, choices);
    return { choice: parsed.choice, confidence: parsed.confidence, latencyMs };
  } catch (err) {
    throw new JevCallError('invalid_response', err instanceof Error ? err.message : 'Invalid TypeSafe response', latencyMs);
  }
}

/**
 * Routes an inbound message turn to the optimal model using TypeSafe Jev.
 *
 * Rules:
 * 1. Missing TYPESAFE_API_KEY or JEV_ROUTER_ENABLED=false -> immediate bypass to gemini-3.8-flash.
 * 2. High confidence trivial / standard -> gemini-3.8-flash.
 * 3. High confidence complex -> gemini-4-argon.
 * 4. Confidence < JEV_CONFIDENCE_THRESHOLD -> overrides to standard (gemini-3.8-flash).
 * 5. Router errors/timeouts -> fail open to gemini-3.8-flash.
 * 6. Send screened message content only after explicit external-routing opt-in.
 * 7. No conversation history, sender identity, or raw provider errors are transmitted.
 */
export async function routeTurnModel(input: JevRouteRequest): Promise<RoutingDecision> {
  try {
    return await callJevModelRoute(input);
  } catch (err) {
    const failure = err instanceof JevCallError ? err : new JevCallError('router_error', 'Router exception');
    if (failure.reason === 'router_error' || failure.reason === 'timeout' || failure.reason === 'invalid_response') {
      logEvent('warn', 'router_classifier_failed');
    }
    const reason = failure.reason === 'http_error'
      ? `${failure.message}; failed open to ${DEFAULT_BYPASS_MODEL}`
      : failure.reason === 'router_error' || failure.reason === 'timeout' || failure.reason === 'invalid_response'
        ? `Router exception; failed open to ${DEFAULT_BYPASS_MODEL}`
        : failure.message;
    return {
      selectedModel: DEFAULT_BYPASS_MODEL,
      tier: 'standard',
      confidence: 0,
      routerLatencyMs: failure.latencyMs,
      reason,
      bypassed: true
    };
  }
}

/**
 * Class-based Jev Model Router wrapper for dependency injection.
 */
export class JevModelRouter {
  constructor(private readonly defaultOptions: Partial<JevRouteRequest> = {}) {}

  async route(message: string, threadContext?: string[], options?: Partial<JevRouteRequest>): Promise<RoutingDecision> {
    return routeTurnModel({
      message,
      threadContext,
      ...this.defaultOptions,
      ...options
    });
  }
}
