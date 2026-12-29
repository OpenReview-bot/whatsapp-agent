import { isRecord } from '../response-validation';
import {
  assertLlmCapabilities,
  llmKnownModelIds,
  type LlmCapabilities,
  type LlmGenerateOptions,
  type LlmGenerateResult,
  type LlmMessage,
  type LlmModelTier,
  type LlmProvider,
  type LlmProviderModels,
  type LlmToolCall,
} from './llm-provider';
import {
  resolveOpenAiCompatibleModelChain,
  resolveOpenAiCompatibleProviderModels,
  type OpenAiCompatibleConfig,
} from './openai-compatible-models';

/**
 * #258 slice 2: the OpenAI-compatible adapter. It speaks the chat-completions
 * contract (ChatGPT, DeepSeek, Kimi, OpenRouter, local servers) over an
 * injectable transport, translating neutral messages/options/results at this
 * boundary only. Auth failures never switch models; the shared fallback
 * engine owns switching, exactly as on the Gemini path.
 *
 * Honest capability limits: this adapter claims no grounded search (the
 * WebSearch slot reports unavailable) and no thinking knob (callers gate on
 * the capability flag). Chat completions carry images but not WhatsApp
 * audio, so non-image media fails closed naming the transcription slot
 * instead of being silently dropped.
 */

export type OpenAiTransport = (url: string, init: RequestInit) => Promise<Response>;

const OPENAI_COMPATIBLE_CAPABILITIES: LlmCapabilities = {
  toolCalling: true,
  jsonSchema: true,
  multimodal: true,
  groundedSearch: false,
  thinking: false,
  audioTranscription: false,
  draftGeneration: true,
};

const MAX_RESPONSE_BYTES = 4_000_000;

interface ErrorWithStatus extends Error {
  status?: number;
  statusCode?: number;
  retryAfterMs?: number;
}

function statusError(message: string, status: number, retryAfter?: number): ErrorWithStatus {
  const err: ErrorWithStatus = new Error(message);
  err.status = status;
  err.statusCode = status;
  if (retryAfter !== undefined) err.retryAfterMs = retryAfter;
  return err;
}

/** OpenAI function parameters are standard JSON Schema; only the object shape is guaranteed. */
export function sanitizeToolParametersForOpenAi(parameters: unknown): Record<string, unknown> {
  return isRecord(parameters) ? parameters : { type: 'object', properties: {} };
}

/**
 * Neutral schemas in this codebase carry Gemini-style uppercase type names
 * (`OBJECT`, `STRING`); JSON Schema wants lowercase. Normalize `type` values
 * recursively and pass every other keyword through unchanged.
 */
export function toOpenAiJsonSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toOpenAiJsonSchema);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'type' && typeof entry === 'string') {
      out[key] = entry.toLowerCase();
    } else if (key === 'type' && Array.isArray(entry)) {
      out[key] = entry.map((item) => (typeof item === 'string' ? item.toLowerCase() : item));
    } else {
      out[key] = toOpenAiJsonSchema(entry);
    }
  }
  return out;
}

type ChatMessage = Record<string, unknown>;

function toolResultContent(result: unknown): string {
  if (typeof result === 'string') return result;
  return JSON.stringify(result) ?? '';
}

export function toOpenAiChatRequest(
  messages: readonly LlmMessage[],
  options: LlmGenerateOptions,
  model: string,
): Record<string, unknown> {
  const chatMessages: ChatMessage[] = [];
  if (options.systemInstruction) {
    chatMessages.push({ role: 'system', content: options.systemInstruction });
  }
  // Tool results pair with earlier tool calls by name, oldest first; the
  // neutral history carries no ids, so server ids ride in providerSignature
  // and synthesized ids stay deterministic per request.
  const pendingToolIds = new Map<string, string[]>();
  let toolCallIndex = 0;
  for (const message of messages) {
    const texts: string[] = [];
    const imageParts: ChatMessage[] = [];
    const toolCalls: ChatMessage[] = [];
    const toolMessages: ChatMessage[] = [];
    for (const part of message.parts) {
      switch (part.type) {
        case 'text':
          texts.push(part.text);
          break;
        case 'media': {
          if (!part.mimeType.toLowerCase().startsWith('image/')) {
            throw new Error(
              `OpenAI-compatible provider cannot send '${part.mimeType}' media: chat completions carry images only; ` +
              'audio transcription uses its own provider slot (#258).',
            );
          }
          imageParts.push({ type: 'image_url', image_url: { url: `data:${part.mimeType};base64,${part.data}` } });
          break;
        }
        case 'toolCall': {
          if (message.role !== 'assistant') {
            throw new Error('tool call parts belong to assistant turns in LLM history');
          }
          const id = part.providerSignature ?? `call_${toolCallIndex}`;
          toolCallIndex++;
          const queue = pendingToolIds.get(part.name) ?? [];
          queue.push(id);
          pendingToolIds.set(part.name, queue);
          toolCalls.push({ id, type: 'function', function: { name: part.name, arguments: JSON.stringify(part.args) } });
          break;
        }
        case 'toolResult': {
          const queue = pendingToolIds.get(part.name) ?? [];
          const id = queue.shift();
          if (!id) {
            throw new Error(`tool result for '${part.name}' has no matching tool call in history`);
          }
          toolMessages.push({ role: 'tool', tool_call_id: id, content: toolResultContent(part.result) });
          break;
        }
        default:
          throw new Error('Unsupported LLM content part');
      }
    }
    chatMessages.push(...toolMessages);
    if (toolCalls.length > 0) {
      chatMessages.push({ role: 'assistant', content: texts.join(''), tool_calls: toolCalls });
    } else if (imageParts.length > 0) {
      chatMessages.push({
        role: message.role,
        content: [...texts.map((text) => ({ type: 'text', text })), ...imageParts],
      });
    } else if (texts.length > 0) {
      chatMessages.push({ role: message.role, content: texts.join('') });
    }
  }
  if (chatMessages.length === 0) {
    throw new Error('OpenAI-compatible request has no messages');
  }
  const body: Record<string, unknown> = { model, messages: chatMessages };
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.maxOutputTokens !== undefined) body.max_tokens = options.maxOutputTokens;
  if (options.tools?.length) {
    // `required` alone lets the model pick any declared tool, so a request that forces several
    // names declares only those; later requests in the loop carry no choice and declare them all.
    const allowed = options.toolChoice?.mode === 'any' ? options.toolChoice.allowedToolNames ?? [] : [];
    const forced = new Set(allowed);
    const declared = allowed.length >= 2 ? options.tools.filter((tool) => forced.has(tool.name)) : options.tools;
    body.tools = declared.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: sanitizeToolParametersForOpenAi(tool.parameters),
      },
    }));
    if (options.toolChoice?.mode === 'any') {
      body.tool_choice = allowed.length === 1
        ? { type: 'function', function: { name: allowed[0] } }
        : 'required';
    } else {
      body.tool_choice = 'auto';
    }
  }
  if (options.responseSchema) {
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: 'response', strict: false, schema: toOpenAiJsonSchema(options.responseSchema) },
    };
  } else if (options.responseMimeType === 'application/json') {
    body.response_format = { type: 'json_object' };
  }
  return body;
}

function parseToolCall(raw: unknown): LlmToolCall {
  if (!isRecord(raw) || !isRecord(raw.function) || typeof raw.function.name !== 'string' || !raw.function.name) {
    throw new Error('OpenAI-compatible API returned a malformed tool call');
  }
  const name = raw.function.name;
  let args: Record<string, unknown>;
  const rawArgs: unknown = raw.function.arguments;
  if (typeof rawArgs === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawArgs);
    } catch {
      throw new Error(`OpenAI-compatible tool '${name}' returned unparsable arguments`);
    }
    if (!isRecord(parsed)) {
      throw new Error(`OpenAI-compatible tool '${name}' returned unparsable arguments`);
    }
    args = parsed;
  } else if (isRecord(rawArgs)) {
    args = rawArgs;
  } else if (rawArgs === undefined) {
    args = {};
  } else {
    throw new Error(`OpenAI-compatible tool '${name}' returned unparsable arguments`);
  }
  const call: LlmToolCall = { name, args };
  if (typeof raw.id === 'string' && raw.id) call.providerSignature = raw.id;
  return call;
}

export function fromOpenAiChatResponse(payload: unknown): LlmGenerateResult {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) {
    throw new Error('OpenAI-compatible API returned a malformed response');
  }
  if (payload.choices.length === 0) {
    throw new Error('OpenAI-compatible API returned no choices');
  }
  const choice: unknown = payload.choices[0];
  if (!isRecord(choice) || !isRecord(choice.message)) {
    throw new Error('OpenAI-compatible API returned a malformed response');
  }
  const message = choice.message;
  let text = '';
  if (typeof message.content === 'string') {
    text = message.content;
  } else if (Array.isArray(message.content)) {
    text = message.content
      .filter((part): part is Record<string, unknown> => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
      .map((part) => String(part.text))
      .join('');
  }
  if (!text && typeof message.refusal === 'string') text = message.refusal;
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls.map(parseToolCall) : [];
  const result: LlmGenerateResult = { text, toolCalls };
  if (typeof payload.model === 'string' && payload.model) result.modelId = payload.model;
  if (isRecord(payload.usage)) {
    const usage: { promptTokens?: number; candidatesTokens?: number } = {};
    if (typeof payload.usage.prompt_tokens === 'number') usage.promptTokens = payload.usage.prompt_tokens;
    if (typeof payload.usage.completion_tokens === 'number') usage.candidatesTokens = payload.usage.completion_tokens;
    if (usage.promptTokens !== undefined || usage.candidatesTokens !== undefined) result.usage = usage;
  }
  return result;
}

function scrubKey(text: string, apiKey?: string): string {
  return apiKey ? text.split(apiKey).join('[redacted]') : text;
}

function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw.trim());
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
}

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly id = 'openai-compatible';
  readonly capabilities: LlmCapabilities = OPENAI_COMPATIBLE_CAPABILITIES;
  readonly models: LlmProviderModels;
  private unifiedModel?: () => string | undefined;

  constructor(
    private readonly config: OpenAiCompatibleConfig,
    private readonly transport: OpenAiTransport = (url, init) => fetch(url, init),
  ) {
    this.models = resolveOpenAiCompatibleProviderModels(config);
  }

  async generate(messages: LlmMessage[], options: LlmGenerateOptions = {}): Promise<LlmGenerateResult> {
    assertLlmCapabilities(this.id, this.capabilities, messages, options);
    // A pinned exactModel call names its model contractually; the Settings
    // unified model never overrides it.
    const unified = options.exactModel ? undefined : this.unifiedModel?.()?.trim();
    // The Settings model wins only inside this provider's configured catalog;
    // a persona model from another provider's era never reaches the wire.
    const model = unified && llmKnownModelIds(this.models).includes(unified)
      ? unified
      : options.model?.trim() || this.models.defaultModel;
    const body = toOpenAiChatRequest(messages, options, model);
    const timeoutMs = Math.max(1, Math.min(60_000, options.deadlineMs ?? 60_000));
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.apiKey) headers.Authorization = `Bearer ${this.config.apiKey}`;
    let response: Response;
    try {
      response = await this.transport(this.config.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        // Operator-configured endpoint; credentials must never bounce.
        redirect: 'error',
        signal: options.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      throw statusError(`OpenAI-compatible transport error: ${scrubKey(detail, this.config.apiKey)}`, 503);
    }
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) {
      throw statusError(`OpenAI-compatible API response exceeded ${MAX_RESPONSE_BYTES} bytes`, response.status);
    }
    if (!response.ok) {
      let detail = '';
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
          detail = parsed.error.message;
        }
      } catch {
        detail = '';
      }
      if (!detail) detail = text ? text.slice(0, 300) : `HTTP ${response.status}: ${response.statusText}`;
      throw statusError(
        `OpenAI-compatible API Error (${response.status}): ${scrubKey(detail.slice(0, 300), this.config.apiKey)}`,
        response.status,
        retryAfterMs(response),
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw statusError(`OpenAI-compatible API returned non-JSON response (${response.status})`, response.status);
    }
    try {
      return fromOpenAiChatResponse(payload);
    } catch (err) {
      if (err instanceof Error) throw statusError(err.message, response.status);
      throw err;
    }
  }

  fallbackChainFor(preferredModel?: string, ...extraFallbacks: Array<string | string[] | undefined>): string[] {
    return resolveOpenAiCompatibleModelChain(this.config, preferredModel, ...extraFallbacks);
  }

  thinkingLevelFor(_model: string, _tier: LlmModelTier): 'LOW' | 'MEDIUM' | 'HIGH' | undefined {
    return undefined;
  }

  setUnifiedModel(resolver: () => string | undefined): void {
    this.unifiedModel = resolver;
  }

  sanitizeToolParameters(parameters: unknown): Record<string, unknown> {
    return sanitizeToolParametersForOpenAi(parameters);
  }
}
