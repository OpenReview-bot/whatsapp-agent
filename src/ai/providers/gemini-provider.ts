import type {
  ChatContent,
  ContentPart,
  GeminiClient,
  GeminiGenerateOptions,
} from '../gemini-client';
import { isRecord } from '../response-validation';
import {
  assertLlmCapabilities,
  type LlmCapabilities,
  type LlmContentPart,
  type LlmGenerateOptions,
  type LlmGenerateResult,
  type LlmMessage,
  type LlmModelTier,
  type LlmProvider,
  type LlmProviderModels,
  type LlmToolCall,
} from './llm-provider';
import {
  geminiThinkingLevelFor,
  resolveGeminiModelChain,
  resolveGeminiProviderModels,
} from './gemini-models';

/**
 * #258: the Gemini adapter. It wraps the existing `GeminiClient` and
 * translates neutral messages/options/results to and from Gemini shapes at
 * this boundary only. The translation is lossless for everything the runtime
 * sends today, so the Gemini path stays byte-identical: same request bodies,
 * same model fallback inside the client (auth failures never switch models),
 * same errors rethrown untouched, same usage numbers.
 */

export type GeminiClientLike = Pick<GeminiClient, 'generateContent' | 'setUnifiedModel' | 'isConfigured'>;

const GEMINI_CAPABILITIES: LlmCapabilities = {
  toolCalling: true,
  jsonSchema: true,
  multimodal: true,
  groundedSearch: true,
  thinking: true,
  audioTranscription: true,
  draftGeneration: true,
};

function toGeminiPart(part: LlmContentPart): ContentPart {
  switch (part.type) {
    case 'text':
      return { text: part.text };
    case 'media':
      return { inlineData: { mimeType: part.mimeType, data: part.data } };
    case 'toolCall': {
      const geminiPart: ContentPart = { functionCall: { name: part.name, args: part.args } };
      if (part.providerSignature) geminiPart.thoughtSignature = part.providerSignature;
      return geminiPart;
    }
    case 'toolResult':
      return { functionResponse: { name: part.name, response: part.result } };
    default:
      throw new Error('Unsupported LLM content part');
  }
}

export function toGeminiContents(messages: readonly LlmMessage[]): ChatContent[] {
  return messages.map((message) => ({
    role: message.role === 'assistant' ? 'model' : message.role,
    parts: message.parts.map(toGeminiPart),
  }));
}

export function toGeminiOptions(options: LlmGenerateOptions): GeminiGenerateOptions {
  const gemini: GeminiGenerateOptions = {};
  if (options.groundedSearch) gemini.googleSearch = true;
  if (options.tools?.length) {
    gemini.functionDeclarations = options.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
    }));
    if (options.toolChoice) {
      gemini.toolConfig = {
        functionCallingConfig: {
          mode: options.toolChoice.mode === 'any' ? 'ANY' : 'AUTO',
          ...(options.toolChoice.allowedToolNames?.length
            ? { allowedFunctionNames: options.toolChoice.allowedToolNames }
            : {}),
        },
      };
    }
  }
  if (options.model !== undefined) gemini.model = options.model;
  if (options.systemInstruction !== undefined) gemini.systemInstruction = options.systemInstruction;
  if (options.temperature !== undefined) gemini.temperature = options.temperature;
  if (options.maxOutputTokens !== undefined) gemini.maxOutputTokens = options.maxOutputTokens;
  if (options.responseMimeType !== undefined) gemini.responseMimeType = options.responseMimeType;
  if (options.responseSchema !== undefined) gemini.responseSchema = options.responseSchema;
  if (options.exactModel) gemini.exactModel = true;
  if (options.deadlineMs !== undefined) gemini.deadlineMs = options.deadlineMs;
  if (options.signal !== undefined) gemini.signal = options.signal;
  if (options.thinking) {
    gemini.thinkingConfig = {
      ...(options.thinking.level !== undefined ? { thinkingLevel: options.thinking.level } : {}),
      ...(options.thinking.budget !== undefined ? { thinkingBudget: options.thinking.budget } : {}),
    };
  }
  return gemini;
}

type GeminiResult = Awaited<ReturnType<GeminiClient['generateContent']>>;

export function fromGeminiResult(result: GeminiResult): LlmGenerateResult {
  const toolCalls: LlmToolCall[] = (result.functionCalls ?? []).map((call) => {
    const toolCall: LlmToolCall = { name: call.name, args: call.args };
    if (call.thoughtSignature) toolCall.providerSignature = call.thoughtSignature;
    return toolCall;
  });
  const neutral: LlmGenerateResult = { text: result.text, toolCalls };
  if (result.usage !== undefined) neutral.usage = result.usage;
  if (result.modelVersion !== undefined) neutral.modelId = result.modelVersion;
  if (result.groundingMetadata !== undefined) {
    neutral.grounding = {
      citations: (result.groundingMetadata.groundingChunks ?? []).map((chunk) => {
        const citation: { uri?: string; title?: string } = {};
        if (chunk.web?.uri !== undefined) citation.uri = chunk.web.uri;
        if (chunk.web?.title !== undefined) citation.title = chunk.web.title;
        return citation;
      }),
    };
  }
  return neutral;
}

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  '$schema',
  '$id',
  '$ref',
  '$defs',
  'definitions',
  'additionalProperties',
  'propertyNames',
  'patternProperties',
  'unevaluatedProperties',
  'contentEncoding',
  'contentMediaType',
  'default',
  'examples',
  'title',
  'readOnly',
  'writeOnly',
  'deprecated'
]);

/**
 * Recursively sanitizes a JSON Schema node into a Gemini FunctionDeclaration-compatible schema.
 * Moved unchanged from the MCP tool adapter, where it ran before #258.
 */
export function sanitizeSchemaForGemini(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) {
    return { type: 'object', properties: {} };
  }

  // Unwrap simple anyOf / oneOf union types (e.g. nullable fields)
  const variants: unknown = Array.isArray(input.anyOf) ? input.anyOf : input.oneOf;
  if (Array.isArray(variants)) {
    const nonNull = variants.find(
      (v: unknown) => isRecord(v) && v.type !== 'null'
    );
    if (nonNull) {
      const sanitized = sanitizeSchemaForGemini(nonNull);
      if (typeof input.description === 'string' && !sanitized.description) {
        sanitized.description = input.description;
      }
      return sanitized;
    }
  }

  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(input)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;

    if (key === 'type' && Array.isArray(value)) {
      const primary = value.find((t) => t !== 'null');
      out.type = typeof primary === 'string' ? primary : 'string';
      if (value.includes('null')) out.nullable = true;
      continue;
    }

    if (key === 'properties' && isRecord(value)) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = sanitizeSchemaForGemini(propSchema);
      }
      out.properties = props;
      continue;
    }

    if (key === 'items' && value && typeof value === 'object') {
      out.items = sanitizeSchemaForGemini(value);
      continue;
    }

    out[key] = value;
  }

  if (!out.type) {
    out.type = out.properties ? 'object' : 'string';
  }
  if (out.type === 'object' && !out.properties) {
    out.properties = {};
  }

  return out;
}

type ProviderEnv = Record<string, string | undefined>;

export class GeminiProvider implements LlmProvider {
  readonly id = 'gemini';
  readonly capabilities: LlmCapabilities = GEMINI_CAPABILITIES;
  readonly models: LlmProviderModels;

  constructor(
    private readonly client: GeminiClientLike,
    env: ProviderEnv = process.env,
  ) {
    this.models = resolveGeminiProviderModels(env);
  }

  async generate(messages: LlmMessage[], options: LlmGenerateOptions = {}): Promise<LlmGenerateResult> {
    assertLlmCapabilities(this.id, this.capabilities, messages, options);
    const result = await this.client.generateContent(toGeminiContents(messages), toGeminiOptions(options));
    return fromGeminiResult(result);
  }

  fallbackChainFor(preferredModel?: string, ...extraFallbacks: Array<string | string[] | undefined>): string[] {
    return resolveGeminiModelChain(preferredModel, ...extraFallbacks);
  }

  thinkingLevelFor(model: string, tier: LlmModelTier): 'LOW' | 'MEDIUM' | 'HIGH' | undefined {
    return geminiThinkingLevelFor(model, tier);
  }

  isConfigured(): boolean {
    return this.client.isConfigured();
  }

  setUnifiedModel(resolver: () => string | undefined): void {
    this.client.setUnifiedModel(resolver);
  }

  sanitizeToolParameters(parameters: unknown): Record<string, unknown> {
    return sanitizeSchemaForGemini(parameters);
  }
}
