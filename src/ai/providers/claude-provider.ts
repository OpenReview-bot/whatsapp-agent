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
  type LlmToolDeclaration,
} from './llm-provider';
import {
  claudeThinkingLevelFor,
  resolveClaudeModelChain,
  resolveClaudeProviderModels,
  type ClaudeConfig,
} from './claude-models';

/**
 * #258 slice 3: the Anthropic Claude adapter. It speaks the Messages API
 * over an injectable transport, translating neutral messages/options/results
 * at this boundary only. Auth failures never switch models; the shared
 * fallback engine owns switching, exactly as on the other adapters.
 *
 * Honest capability limits: this adapter claims no grounded search (the
 * WebSearch slot reports unavailable) and no audio transcription (the
 * Messages API takes images and PDF documents, not WhatsApp audio; the
 * transcription slot reports unavailable instead of dropping voice notes).
 * Extended thinking is supported: levels map to token budgets, temperature
 * is suppressed while thinking is on (the API rejects other values), and
 * thinking blocks round-trip through tool loops inside the opaque
 * `providerSignature` so the API's signed-thinking rule holds.
 */

export type ClaudeTransport = (url: string, init: RequestInit) => Promise<Response>;

const CLAUDE_CAPABILITIES: LlmCapabilities = {
  toolCalling: true,
  jsonSchema: true,
  multimodal: true,
  groundedSearch: false,
  thinking: true,
  audioTranscription: false,
  draftGeneration: true,
};

const MAX_RESPONSE_BYTES = 4_000_000;
const DEFAULT_MAX_TOKENS = 4096;
const STRUCTURED_RESPONSE_TOOL = 'structured_response';
const THINKING_BUDGETS: Record<'LOW' | 'MEDIUM' | 'HIGH', number> = {
  LOW: 2048,
  MEDIUM: 6144,
  HIGH: 12288,
};
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const IMAGE_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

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

/**
 * Neutral schemas in this codebase carry Gemini-style uppercase type names
 * (`OBJECT`, `STRING`); Anthropic wants standard JSON Schema. Normalize
 * `type` values recursively, pass every other keyword through unchanged,
 * and guarantee the object root the Messages API requires.
 */
export function sanitizeToolParametersForClaude(parameters: unknown): Record<string, unknown> {
  const normalized = toClaudeJsonSchema(parameters);
  if (!isRecord(normalized)) return { type: 'object', properties: {} };
  if (normalized.type === undefined) normalized.type = 'object';
  if (normalized.type === 'object' && !isRecord(normalized.properties)) normalized.properties = {};
  return normalized;
}

function toClaudeJsonSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toClaudeJsonSchema);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'type' && typeof entry === 'string') {
      out[key] = entry.toLowerCase();
    } else if (key === 'type' && Array.isArray(entry)) {
      out[key] = entry.map((item) => (typeof item === 'string' ? item.toLowerCase() : item));
    } else {
      out[key] = toClaudeJsonSchema(entry);
    }
  }
  return out;
}

type ContentBlock = Record<string, unknown>;

interface ClaudeMessage {
  role: 'user' | 'assistant';
  content: ContentBlock[];
}

interface ThinkingBlock {
  thinking: string;
  signature: string;
}

/**
 * The opaque signature a tool call carries back into history: the server
 * tool id, plus any signed thinking blocks the API requires to be echoed
 * verbatim before that tool_use in a thinking-enabled tool loop.
 */
interface SignatureEnvelope {
  v: 1;
  id: string;
  thinking?: ThinkingBlock[];
}

function encodeSignature(id: string, thinking: ThinkingBlock[]): string {
  if (thinking.length === 0) return id;
  const envelope: SignatureEnvelope = { v: 1, id, thinking };
  return JSON.stringify(envelope);
}

function decodeSignature(signature: string | undefined, fallbackId: string): { id: string; thinking: ThinkingBlock[] } {
  if (!signature) return { id: fallbackId, thinking: [] };
  try {
    const parsed: unknown = JSON.parse(signature);
    if (isRecord(parsed) && parsed.v === 1 && typeof parsed.id === 'string' && parsed.id) {
      const thinking = Array.isArray(parsed.thinking)
        ? parsed.thinking.filter((b): b is ThinkingBlock => isRecord(b) && typeof b.thinking === 'string' && typeof b.signature === 'string')
        : [];
      return { id: parsed.id, thinking };
    }
  } catch {
    // A plain server id, not an envelope.
  }
  return { id: signature, thinking: [] };
}

function toolResultContent(result: unknown): string {
  if (typeof result === 'string') return result;
  return JSON.stringify(result) ?? '';
}

function mediaBlock(mimeType: string, data: string): ContentBlock {
  const normalized = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  if (IMAGE_MEDIA_TYPES.has(normalized)) {
    return { type: 'image', source: { type: 'base64', media_type: normalized, data } };
  }
  if (normalized === 'application/pdf') {
    return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
  }
  if (normalized.startsWith('audio/')) {
    throw new Error(
      `Claude provider cannot send '${mimeType}' media: the Messages API carries images and PDF documents only; ` +
      'audio transcription uses its own provider slot (#258).',
    );
  }
  throw new Error(`Claude provider cannot send '${mimeType}' media: unsupported media type for the Messages API.`);
}

export function toClaudeMessagesRequest(
  messages: readonly LlmMessage[],
  options: LlmGenerateOptions,
  model: string,
): Record<string, unknown> {
  const systemParts: string[] = [];
  if (options.systemInstruction) systemParts.push(options.systemInstruction);
  const claudeMessages: ClaudeMessage[] = [];
  const pushBlocks = (role: 'user' | 'assistant', blocks: ContentBlock[]) => {
    if (blocks.length === 0) return;
    const last = claudeMessages[claudeMessages.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      claudeMessages.push({ role, content: blocks });
    }
  };
  // Tool results pair with earlier tool calls by name, oldest first; the
  // neutral history carries no ids, so server ids ride in providerSignature
  // and synthesized ids stay deterministic per request.
  const pendingToolIds = new Map<string, string[]>();
  let toolCallIndex = 0;
  for (const message of messages) {
    if (message.role === 'system') {
      for (const part of message.parts) {
        if (part.type === 'text' && part.text) systemParts.push(part.text);
      }
      continue;
    }
    const blocks: ContentBlock[] = [];
    const thinkingBlocks: ContentBlock[] = [];
    for (const part of message.parts) {
      switch (part.type) {
        case 'text':
          if (part.text) blocks.push({ type: 'text', text: part.text });
          break;
        case 'media':
          blocks.push(mediaBlock(part.mimeType, part.data));
          break;
        case 'toolCall': {
          if (message.role !== 'assistant') {
            throw new Error('tool call parts belong to assistant turns in LLM history');
          }
          const { id, thinking } = decodeSignature(part.providerSignature, `toolu_synth_${toolCallIndex}`);
          toolCallIndex++;
          for (const block of thinking) {
            thinkingBlocks.push({ type: 'thinking', thinking: block.thinking, signature: block.signature });
          }
          const queue = pendingToolIds.get(part.name) ?? [];
          queue.push(id);
          pendingToolIds.set(part.name, queue);
          blocks.push({ type: 'tool_use', id, name: part.name, input: part.args });
          break;
        }
        case 'toolResult': {
          const queue = pendingToolIds.get(part.name) ?? [];
          const id = queue.shift();
          if (!id) {
            throw new Error(`tool result for '${part.name}' has no matching tool call in history`);
          }
          blocks.push({ type: 'tool_result', tool_use_id: id, content: toolResultContent(part.result) });
          break;
        }
        default:
          throw new Error('Unsupported LLM content part');
      }
    }
    // Signed thinking blocks must precede the tool_use blocks they led to.
    pushBlocks(message.role, [...thinkingBlocks, ...blocks]);
  }
  if (claudeMessages.length === 0) {
    throw new Error('Claude request has no messages');
  }
  if (claudeMessages[0]?.role !== 'user') {
    throw new Error('Claude request first message must be a user turn');
  }

  const body: Record<string, unknown> = { model, messages: claudeMessages };
  if (systemParts.length > 0) body.system = systemParts.join('\n\n');

  const thinkingBudget = options.thinking
    ? Math.max(1024, options.thinking.budget ?? THINKING_BUDGETS[options.thinking.level ?? 'MEDIUM'])
    : undefined;
  let maxTokens = options.maxOutputTokens ?? DEFAULT_MAX_TOKENS;
  if (thinkingBudget !== undefined) {
    // The Messages API requires max_tokens above the thinking budget.
    maxTokens = Math.max(maxTokens, thinkingBudget + 1024);
    body.thinking = { type: 'enabled', budget_tokens: thinkingBudget };
  } else if (options.temperature !== undefined) {
    // Temperature must be 1 or unset while thinking is enabled; the
    // thinking branch above deliberately omits it.
    body.temperature = options.temperature;
  }
  body.max_tokens = maxTokens;

  const tools: ContentBlock[] = [];
  for (const tool of forcedToolSubset(options)) {
    if (!TOOL_NAME_PATTERN.test(tool.name)) {
      throw new Error(`Claude tool name '${tool.name}' is invalid: tool names must match ${TOOL_NAME_PATTERN.source}`);
    }
    tools.push({
      name: tool.name,
      description: tool.description,
      input_schema: sanitizeToolParametersForClaude(tool.parameters),
    });
  }
  if (options.responseSchema) {
    // Structured output crosses as a forced tool call whose input_schema is
    // the caller's schema — the Messages API's portable structured-output
    // contract. With caller tools present the choice stays automatic so a
    // real tool call is never precluded.
    tools.push({
      name: STRUCTURED_RESPONSE_TOOL,
      description: 'Return the response in the required structured format.',
      input_schema: sanitizeToolParametersForClaude(options.responseSchema),
    });
    body.tool_choice = (options.tools?.length ?? 0) > 0
      ? { type: 'auto' }
      : { type: 'tool', name: STRUCTURED_RESPONSE_TOOL };
  } else if (tools.length > 0) {
    if (options.toolChoice?.mode === 'any' && thinkingBudget === undefined) {
      const allowed = options.toolChoice.allowedToolNames ?? [];
      body.tool_choice = allowed.length === 1
        ? { type: 'tool', name: allowed[0] }
        : { type: 'any' };
    } else {
      // Extended thinking accepts only an automatic tool choice; forcing a tool with it is a 400.
      body.tool_choice = { type: 'auto' };
    }
  }
  if (tools.length > 0) body.tools = tools;
  return body;
}

/**
 * The tools to declare. When several names are forced, `any` alone would still let the model pick
 * any declared tool, so only the forced ones are declared on that request; later requests in the
 * loop carry no tool choice and declare the full set again.
 */
function forcedToolSubset(options: LlmGenerateOptions): LlmToolDeclaration[] {
  const all = options.tools ?? [];
  const allowed = options.toolChoice?.mode === 'any' ? options.toolChoice.allowedToolNames ?? [] : [];
  if (allowed.length < 2) return all;
  const names = new Set(allowed);
  return all.filter((tool) => names.has(tool.name));
}

export function fromClaudeMessagesResponse(payload: unknown): LlmGenerateResult {
  if (!isRecord(payload) || !Array.isArray(payload.content)) {
    throw new Error('Claude API returned a malformed response');
  }
  const texts: string[] = [];
  const toolCalls: LlmToolCall[] = [];
  const thinking: ThinkingBlock[] = [];
  let structuredText: string | undefined;
  for (const block of payload.content) {
    if (!isRecord(block) || typeof block.type !== 'string') {
      throw new Error('Claude API returned a malformed response');
    }
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string') texts.push(block.text);
        break;
      case 'thinking':
        if (typeof block.thinking === 'string' && typeof block.signature === 'string') {
          thinking.push({ thinking: block.thinking, signature: block.signature });
        }
        break;
      case 'tool_use': {
        if (typeof block.name !== 'string' || !block.name || !isRecord(block.input)) {
          throw new Error('Claude API returned a malformed tool call');
        }
        if (block.name === STRUCTURED_RESPONSE_TOOL) {
          structuredText = JSON.stringify(block.input);
          break;
        }
        const call: LlmToolCall = { name: block.name, args: block.input };
        if (typeof block.id === 'string' && block.id) {
          // Signed thinking rides the first tool call back into history.
          call.providerSignature = encodeSignature(block.id, toolCalls.length === 0 ? thinking : []);
        }
        toolCalls.push(call);
        break;
      }
      default:
        // Unknown block types (server tools, citations) carry no neutral
        // meaning today; text and tool_use above are the contract.
        break;
    }
  }
  const result: LlmGenerateResult = { text: structuredText ?? texts.join(''), toolCalls };
  if (typeof payload.model === 'string' && payload.model) result.modelId = payload.model;
  if (isRecord(payload.usage)) {
    const usage: { promptTokens?: number; candidatesTokens?: number } = {};
    if (typeof payload.usage.input_tokens === 'number') usage.promptTokens = payload.usage.input_tokens;
    if (typeof payload.usage.output_tokens === 'number') usage.candidatesTokens = payload.usage.output_tokens;
    if (usage.promptTokens !== undefined || usage.candidatesTokens !== undefined) result.usage = usage;
  }
  return result;
}

function scrubKey(text: string, apiKey?: string): string {
  let scrubbed = apiKey ? text.split(apiKey).join('[redacted]') : text;
  // Defensive: an Anthropic-shaped key echoed by an upstream error is
  // redacted even when it is not the configured key.
  scrubbed = scrubbed.replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted]');
  return scrubbed;
}

function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw.trim());
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
}

export class ClaudeProvider implements LlmProvider {
  readonly id = 'claude';
  readonly capabilities: LlmCapabilities = CLAUDE_CAPABILITIES;
  readonly models: LlmProviderModels;
  private unifiedModel?: () => string | undefined;

  constructor(
    private readonly config: ClaudeConfig,
    private readonly transport: ClaudeTransport = (url, init) => fetch(url, init),
  ) {
    this.models = resolveClaudeProviderModels(config);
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
    const body = toClaudeMessagesRequest(messages, options, model);
    const timeoutMs = Math.max(1, Math.min(60_000, options.deadlineMs ?? 60_000));
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': this.config.version,
    };
    if (this.config.apiKey) headers['x-api-key'] = this.config.apiKey;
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
      throw statusError(`Claude transport error: ${scrubKey(detail, this.config.apiKey)}`, 503);
    }
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) {
      throw statusError(`Claude API response exceeded ${MAX_RESPONSE_BYTES} bytes`, response.status);
    }
    if (!response.ok) {
      let detail = '';
      let errorType = '';
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed) && isRecord(parsed.error)) {
          if (typeof parsed.error.message === 'string') detail = parsed.error.message;
          if (typeof parsed.error.type === 'string') errorType = parsed.error.type;
        }
      } catch {
        detail = '';
      }
      if (!detail) detail = text ? text.slice(0, 300) : `HTTP ${response.status}: ${response.statusText}`;
      const typeLabel = errorType ? ` ${errorType}` : '';
      throw statusError(
        `Claude API Error (${response.status}${typeLabel}): ${scrubKey(detail.slice(0, 300), this.config.apiKey)}`,
        response.status,
        retryAfterMs(response),
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw statusError(`Claude API returned non-JSON response (${response.status})`, response.status);
    }
    try {
      return fromClaudeMessagesResponse(payload);
    } catch (err) {
      if (err instanceof Error) throw statusError(err.message, response.status);
      throw err;
    }
  }

  fallbackChainFor(preferredModel?: string, ...extraFallbacks: Array<string | string[] | undefined>): string[] {
    return resolveClaudeModelChain(this.config, preferredModel, ...extraFallbacks);
  }

  thinkingLevelFor(model: string, tier: LlmModelTier): 'LOW' | 'MEDIUM' | 'HIGH' {
    return claudeThinkingLevelFor(model, tier);
  }

  setUnifiedModel(resolver: () => string | undefined): void {
    this.unifiedModel = resolver;
  }

  sanitizeToolParameters(parameters: unknown): Record<string, unknown> {
    return sanitizeToolParametersForClaude(parameters);
  }
}
