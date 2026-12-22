import {
  userTextMessage,
  type LlmGroundingCitation,
  type LlmProvider,
} from './llm-provider';

/**
 * #258 slice 2: the WebSearch capability slot.
 *
 * Grounded web answers are a separate capability from text generation: a
 * provider may generate perfectly well and still have no web search. The
 * slot makes that explicit — `createWebSearchProvider` returns a grounded
 * implementation for providers with the `groundedSearch` capability and an
 * honest unavailable slot otherwise. Unavailable means search refuses with
 * `WebSearchUnavailableError`; nothing ever fabricates a grounded answer
 * from an ungrounded model.
 */

export interface WebSearchRequest {
  prompt: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface WebSearchResult {
  answer: string;
  citations: LlmGroundingCitation[];
}

export interface WebSearchProvider {
  readonly id: string;
  readonly available: boolean;
  readonly unavailableReason?: string;
  search(request: WebSearchRequest): Promise<WebSearchResult>;
}

export class WebSearchUnavailableError extends Error {
  readonly provider: string;
  constructor(provider: string, reason: string) {
    super(`Web search is unavailable: ${reason}`);
    this.name = 'WebSearchUnavailableError';
    this.provider = provider;
  }
}

export function createUnavailableWebSearch(reason: string): WebSearchProvider {
  return {
    id: 'unavailable',
    available: false,
    unavailableReason: reason,
    async search(): Promise<WebSearchResult> {
      throw new WebSearchUnavailableError('unavailable', reason);
    },
  };
}

/** Builds the WebSearch slot for the active LLM provider. */
export function createWebSearchProvider(provider: LlmProvider): WebSearchProvider {
  if (!provider.capabilities.groundedSearch) {
    return createUnavailableWebSearch(`LLM provider '${provider.id}' has no grounded web search capability`);
  }
  return {
    id: `${provider.id}-grounded`,
    available: true,
    async search(request: WebSearchRequest): Promise<WebSearchResult> {
      const result = await provider.generate([userTextMessage(request.prompt)], {
        model: provider.models.purposes.groundedSearch,
        groundedSearch: true,
        temperature: 0.1,
        maxOutputTokens: request.maxOutputTokens ?? 1200,
        ...(request.signal ? { signal: request.signal } : {}),
        ...(request.deadlineMs !== undefined ? { deadlineMs: request.deadlineMs } : {}),
      });
      return { answer: result.text, citations: result.grounding?.citations ?? [] };
    },
  };
}
