import {
  llmKnownModelIds,
  type LlmProvider,
} from './llm-provider';
import {
  VertexDraftAdapter,
  VertexDraftAdapterError,
  type VertexDraftAdapterOptions,
} from './vertex-draft';

/**
 * #258 slice 4: the objective-draft capability slot.
 *
 * Draft generation for the Team Coordinator planner is a stricter contract
 * than ordinary generation: one call, temperature 0, JSON only, a pinned
 * model, no fallback to another model, and the answering model's identity
 * reported and verified. The slot makes that explicit, exactly like the
 * speech and WebSearch slots: an implementation when the runtime can
 * actually honor the contract, an honest unavailable slot otherwise.
 *
 * Two implementations sit behind the slot:
 * - `vertex-draft`: the Vertex AI implementation (`vertex-draft.ts`), used
 *   when the trusted host supplies explicit Vertex options. It pins the
 *   exact publisher model id and verifies `modelVersion` on the wire.
 * - `${provider.id}-draft`: a provider-backed implementation through the
 *   `LlmProvider` seam, for providers declaring the `draftGeneration`
 *   capability. It makes one `exactModel` call and fails closed when the
 *   reported model identity is missing or differs from the pin — a draft
 *   is never attributed to a model that did not produce it.
 *
 * Configuration fails closed: a pinned model the provider does not know,
 * or invalid Vertex options, yields an unavailable slot with the reason
 * instead of a silent substitution.
 */

export interface DraftModelRequest {
  modelId: string;
  inputJson: string;
  systemInstruction: string;
  responseFormat: 'json';
  temperature: 0;
  maxOutputTokens: number;
  deadlineMs: number;
  signal: AbortSignal;
}

export interface DraftModelResponse {
  text: string;
  actualModelId: string;
  functionCalls?: readonly unknown[];
}

export interface ObjectiveDraftModel {
  /** An approved adapter must honor the deadline, make no fallback calls, and report the actual model identity. */
  generateOnce(request: DraftModelRequest): Promise<DraftModelResponse>;
}

/** Operator-safe mount facts for status/doctor parity; never carries credential material. */
export interface DraftMountInfo {
  readonly implementation: 'vertex-rest' | 'provider-backed';
  readonly tokenSource?: 'service_account' | 'metadata';
  readonly projectId?: string;
  readonly location?: string;
}

/** Live mount health: mount facts plus token-cache state, without the token itself. */
export interface DraftMountHealth extends DraftMountInfo {
  readonly tokenCached?: boolean;
  readonly tokenExpiresInSec?: number;
}

export interface DraftProvider extends ObjectiveDraftModel {
  readonly id: string;
  readonly available: boolean;
  readonly unavailableReason?: string;
  /** The model this slot is pinned to, when available. */
  readonly modelId?: string;
  /** Which implementation backs the slot and how it is mounted, when available. */
  readonly mount?: DraftMountInfo;
  /** Fresh mount health for status surfaces; undefined when the slot has no mount to report. */
  readonly health?: () => DraftMountHealth | undefined;
}

type DraftErrorCode =
  | 'invalid_request'
  | 'invalid_response'
  | 'deadline'
  | 'request_failed'
  | 'model_mismatch'
  | 'model_identity_unverified';

export class DraftProviderError extends Error {
  constructor(readonly code: DraftErrorCode) {
    super(code);
    this.name = 'DraftProviderError';
  }
}

export class DraftUnavailableError extends Error {
  readonly provider: string;
  constructor(provider: string, reason: string) {
    super(`Objective draft generation is unavailable: ${reason}`);
    this.name = 'DraftUnavailableError';
    this.provider = provider;
  }
}

const MAX_DEADLINE_MS = 15_000;
const MAX_OUTPUT_TOKENS = 2600;
const MAX_CANDIDATE_BYTES = 20_000;

function boundedText(value: string, bytes: number): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= bytes && Buffer.byteLength(value, 'utf8') <= bytes;
}

function assertDraftRequest(request: DraftModelRequest, pinnedModelId: string): void {
  if (request.modelId !== pinnedModelId || request.responseFormat !== 'json' || request.temperature !== 0
    || !Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1 || request.maxOutputTokens > MAX_OUTPUT_TOKENS
    || !Number.isSafeInteger(request.deadlineMs) || request.deadlineMs < 1 || request.deadlineMs > MAX_DEADLINE_MS
    || !(request.signal instanceof AbortSignal) || !boundedText(request.inputJson, 64_000) || !boundedText(request.systemInstruction, 16_000)) {
    throw new DraftProviderError('invalid_request');
  }
}

export function createUnavailableDraft(reason: string): DraftProvider {
  return {
    id: 'unavailable',
    available: false,
    unavailableReason: reason,
    async generateOnce(): Promise<DraftModelResponse> {
      throw new DraftUnavailableError('unavailable', reason);
    },
  };
}

function createProviderBackedDraft(provider: LlmProvider, modelId: string): DraftProvider {
  const mount: DraftMountInfo = { implementation: 'provider-backed' };
  return {
    id: `${provider.id}-draft`,
    available: true,
    modelId,
    mount,
    health: () => mount,
    async generateOnce(request: DraftModelRequest): Promise<DraftModelResponse> {
      assertDraftRequest(request, modelId);
      let result;
      try {
        result = await provider.generate(
          [{ role: 'user', parts: [{ type: 'text', text: request.inputJson }] }],
          {
            model: modelId,
            exactModel: true,
            systemInstruction: request.systemInstruction,
            temperature: 0,
            maxOutputTokens: request.maxOutputTokens,
            responseMimeType: 'application/json',
            deadlineMs: request.deadlineMs,
            signal: request.signal,
          },
        );
      } catch (error) {
        if (request.signal.aborted) throw new DraftProviderError('deadline');
        throw error;
      }
      if (request.signal.aborted) throw new DraftProviderError('deadline');
      if (result.modelId === undefined) throw new DraftProviderError('model_identity_unverified');
      if (result.modelId !== modelId) throw new DraftProviderError('model_mismatch');
      if (result.toolCalls.length > 0) {
        return { text: result.text, actualModelId: result.modelId, functionCalls: result.toolCalls };
      }
      if (!boundedText(result.text, MAX_CANDIDATE_BYTES) || !result.text.trim()) {
        throw new DraftProviderError('invalid_response');
      }
      return { text: result.text, actualModelId: result.modelId };
    },
  };
}

export interface DraftSlotOptions {
  /** Active LLM provider for the provider-backed implementation. */
  provider?: LlmProvider;
  /** Explicit Vertex options from the trusted host; takes precedence over the provider. */
  vertex?: VertexDraftAdapterOptions;
  /** Model to pin the provider-backed implementation to; defaults to the provider's default model. */
  modelId?: string;
}

/** Builds the draft slot. Never throws: invalid configuration is an unavailable slot with its reason. */
export function createDraftProvider(options: DraftSlotOptions): DraftProvider {
  if (options.vertex) {
    try {
      const adapter = new VertexDraftAdapter(options.vertex);
      const mount: DraftMountInfo = {
        implementation: 'vertex-rest',
        projectId: options.vertex.projectId,
        location: options.vertex.location,
      };
      return {
        id: 'vertex-draft',
        available: true,
        modelId: options.vertex.modelId,
        mount,
        health: () => mount,
        generateOnce: (request) => adapter.generateOnce(request),
      };
    } catch (error) {
      const reason = error instanceof VertexDraftAdapterError
        ? `Vertex draft configuration is invalid (${error.code}); check the project, location, and exact publisher model id`
        : 'Vertex draft configuration is invalid';
      return createUnavailableDraft(reason);
    }
  }
  const provider = options.provider;
  if (!provider) {
    return createUnavailableDraft('no LLM provider or Vertex draft configuration was supplied');
  }
  if (!provider.capabilities.draftGeneration) {
    return createUnavailableDraft(
      `LLM provider '${provider.id}' does not support the 'draftGeneration' capability (pinned single-shot generation with a verified model identity)`,
    );
  }
  const modelId = options.modelId?.trim() || provider.models.defaultModel;
  if (!llmKnownModelIds(provider.models).includes(modelId)) {
    return createUnavailableDraft(
      `draft model '${modelId}' is not a model LLM provider '${provider.id}' knows; refusing to substitute another model`,
    );
  }
  return createProviderBackedDraft(provider, modelId);
}
