import { isRecord } from './response-validation';
import { logEvent } from '../observability/safe-log';
import { buildGcloudEnv } from '../spawn-env';

export interface GeminiGenerateOptions {
  googleSearch?: boolean;
  functionDeclarations?: Array<{name:string;description:string;parameters?:unknown}>;
  toolConfig?: {
    functionCallingConfig: {
      mode: 'AUTO' | 'ANY' | 'NONE';
      allowedFunctionNames?: string[];
    };
  };
  model?: string;
  systemInstruction?: string;
  temperature?: number;
  maxOutputTokens?: number;
  responseMimeType?: string;
  responseSchema?: Record<string, unknown>;
  /** WA-012: end-to-end deadline (ms) shared with the provider resilience layer and
   * caller cancellation. Per-request timeout is min(60s, remaining deadline). */
  deadlineMs?: number;
  signal?: AbortSignal;
  /**
   * Pinned single-shot call (#258 slice 4): use `model` verbatim — the
   * Settings unified-model override and the 404/429 model fallback chain
   * are both skipped, so the answering model is the requested one or the
   * call fails. The result carries the response's `modelVersion`.
   */
  exactModel?: boolean;
  thinkingConfig?: {
    thinkingLevel?: 'HIGH' | 'LOW' | 'MEDIUM';
    thinkingBudget?: number;
  };
}

export interface ContentPart {
  text?: string;
  functionCall?: {name:string;args?:Record<string,unknown>};
  functionResponse?: {name:string;response:unknown};
  /**
   * Opaque signature Gemini thinking models attach to a function call. A model turn sent
   * back in history must carry it on the same part, or the API rejects the request (400).
   */
  thoughtSignature?: string;
  inlineData?: {
    mimeType: string;
    data: string; // Base64
  };
}

export interface ChatContent {
  role: 'user' | 'model' | 'system';
  parts: ContentPart[];
}

interface GeminiApiCandidatePart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  thoughtSignature?: string;
}

/** A function call the model asked for, with the signature to echo back in history. */
export interface GeminiFunctionCall {
  name: string;
  args: Record<string, unknown>;
  thoughtSignature?: string;
}

/** The model turn to put back in history for these calls, signatures included. */
export function functionCallTurn(calls: readonly GeminiFunctionCall[]): ChatContent {
  return {
    role: 'model',
    parts: calls.map((call) => {
      const part: ContentPart = { functionCall: { name: call.name, args: call.args } };
      if (call.thoughtSignature) part.thoughtSignature = call.thoughtSignature;
      return part;
    }),
  };
}

interface GeminiApiResponse {
  error?: { message?: string };
  modelVersion?: string;
  candidates?: Array<{
    content?: { parts?: GeminiApiCandidatePart[] };
    groundingMetadata?: {
      groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
}

function isCandidatePart(value: unknown): value is GeminiApiCandidatePart {
  if (!isRecord(value) || (value.text !== undefined && typeof value.text !== 'string')) return false;
  if (value.thoughtSignature !== undefined && typeof value.thoughtSignature !== 'string') return false;
  const call = value.functionCall;
  return call === undefined || (isRecord(call) && typeof call.name === 'string' &&
    (call.args === undefined || isRecord(call.args)));
}

function isGeminiResponse(value: unknown): value is GeminiApiResponse {
  if (!isRecord(value)) return false;
  const { error, candidates, usageMetadata: usage } = value;
  return (error === undefined || (isRecord(error) && (error.message === undefined || typeof error.message === 'string'))) &&
    (usage === undefined || (isRecord(usage) &&
      (usage.promptTokenCount === undefined || typeof usage.promptTokenCount === 'number') &&
      (usage.candidatesTokenCount === undefined || typeof usage.candidatesTokenCount === 'number'))) &&
    (candidates === undefined || (Array.isArray(candidates) && candidates.every((candidate: unknown) => {
      if (!isRecord(candidate)) return false;
      const { content, groundingMetadata } = candidate;
      if (content !== undefined && (!isRecord(content) ||
          (content.parts !== undefined && (!Array.isArray(content.parts) || !content.parts.every(isCandidatePart))))) {
        return false;
      }
      if (groundingMetadata === undefined) return true;
      if (!isRecord(groundingMetadata)) return false;
      const chunks = groundingMetadata.groundingChunks;
      return chunks === undefined || (Array.isArray(chunks) && chunks.every((chunk: unknown) => {
        if (!isRecord(chunk)) return false;
        const web = chunk.web;
        return web === undefined || (isRecord(web) &&
          (web.uri === undefined || typeof web.uri === 'string') &&
          (web.title === undefined || typeof web.title === 'string'));
      }));
    })));
}

interface ErrorWithStatus extends Error {
  status?: number;
  statusCode?: number;
}

async function readGeminiResponse(response: Response): Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  data: GeminiApiResponse | null;
  text: string;
}> {
  const text = await response.text();
  let parsed: GeminiApiResponse | null = null;
  try {
    const value: unknown = JSON.parse(text);
    if (isGeminiResponse(value)) parsed = value;
  } catch {
    parsed = null;
  }
  return { ok: response.ok, status: response.status, statusText: response.statusText, data: parsed, text };
}

function applyFunctionTools(body: Record<string, unknown>, options: GeminiGenerateOptions): void {
  if (!options.functionDeclarations?.length) return;
  if (options.googleSearch) throw new Error('Function calling and Search grounding cannot share one tool request');
  body.tools = [{ functionDeclarations: options.functionDeclarations }];
  if (options.toolConfig) body.toolConfig = options.toolConfig;
}

export class GeminiClient {
  private apiKey?: string;
  private readonly vertexOnly: boolean;
  private readonly apiKeyOnly: boolean;
  private project?: string;
  private location = 'global';
  private accessToken?: string;
  private tokenExpiresAt = 0;

  private unifiedModel?: () => string | undefined;

  constructor(options: { apiKey?: string; project?: string; location?: string; provider?: 'vertex' | 'api_key' | 'auto' } = {}) {
    const provider = options.provider ?? process.env.GEMINI_PROVIDER;
    this.vertexOnly = provider === 'vertex';
    this.apiKeyOnly = provider === 'api_key';
    this.apiKey = this.vertexOnly ? undefined : options.apiKey || process.env.GEMINI_API_KEY;
    this.project = options.project || process.env.GOOGLE_CLOUD_PROJECT;
    this.location = options.location || process.env.GOOGLE_CLOUD_LOCATION || 'global';
  }

  /** #459: whether a provider credential is configured at all (publish-gate fact; no network probe). */
  isConfigured(): boolean {
    return Boolean(this.apiKey || this.project);
  }

  /**
   * Lazily fetches or refreshes access token from gcloud CLI
   */
  private async ensureAuth(): Promise<{ type: 'api_key' | 'vertex'; tokenOrKey: string; project?: string }> {
    // api_key mode (the Docker contract) never depends on a gcloud binary being present.
    if (this.apiKeyOnly) {
      if (!this.apiKey) throw new Error('GEMINI_PROVIDER=api_key requires GEMINI_API_KEY to be set.');
      return { type: 'api_key', tokenOrKey: this.apiKey };
    }
    const now = Date.now();
    if (this.accessToken && now < this.tokenExpiresAt - 60_000) {
      return { type: 'vertex', tokenOrKey: this.accessToken, project: this.project };
    }

    try {
      if (!this.project) {
        const proc = Bun.spawn(['gcloud', 'config', 'get-value', 'project'], {
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: 15_000,
          killSignal: 'SIGKILL',
          env: buildGcloudEnv()
        });
        const project = (await new Response(proc.stdout).text()).trim();
        if (await proc.exited !== 0 || !project || project === '(unset)') throw new Error('gcloud project unavailable');
        this.project = project;
      }

      // Fetch access token via gcloud CLI (active session)
      const account = process.env.GOOGLE_CLOUD_ACCOUNT?.trim();
      const tokenProc = Bun.spawn(['gcloud', 'auth', 'print-access-token', ...(account ? ['--account', account] : [])], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 15_000,
        killSignal: 'SIGKILL',
        env: buildGcloudEnv()
      });
      const token = (await new Response(tokenProc.stdout).text()).trim();

      if (await tokenProc.exited === 0 && token.length > 20) {
        this.accessToken = token;
        this.tokenExpiresAt = now + 50 * 60 * 1000; // 50 minutes
        return { type: 'vertex', tokenOrKey: this.accessToken, project: this.project };
      }
    } catch {
      // Ignore gcloud error if fallback available
    }

    if (this.vertexOnly) throw new Error('Vertex AI authentication failed. Check the configured gcloud account and project.');
    if (this.apiKey) {
      return { type: 'api_key', tokenOrKey: this.apiKey };
    }

    throw new Error('No valid Gemini authentication found. Please run "gcloud auth login" or set GEMINI_API_KEY.');
  }

  /**
   * Generates content using either Gemini Developer API or Vertex AI
   */
  /**
   * Makes the owner's Settings model the only text model: every generateContent call uses what
   * `resolver` returns (when it returns a model). Voice notes use their own TTS model.
   */
  setUnifiedModel(resolver: () => string | undefined): void {
    this.unifiedModel = resolver;
  }

  async generateContent(contents: ChatContent[], options: GeminiGenerateOptions = {}): Promise<{
    text: string;
    groundingMetadata?: { groundingChunks?: Array<{ web?: { uri?: string; title?: string } }> };
    functionCalls?: GeminiFunctionCall[];
    usage?: { promptTokens?: number; candidatesTokens?: number };
    /** Model identity reported by the API response (`modelVersion`), when present. */
    modelVersion?: string;
  }> {
    const auth = await this.ensureAuth();
    // The owner's Settings model answers every conversation (customers, team, CEO) whatever
    // model a caller asked for. A thinking level chosen for another model is dropped with it.
    // A pinned exactModel call is the one exception: it names its model contractually.
    const unified = options.exactModel ? undefined : this.unifiedModel?.()?.trim();
    const model = unified || options.model || 'gemini-4-argon';
    const thinkingConfig = unified && options.model && options.model !== unified ? undefined : options.thinkingConfig;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-goog-api-client': 'vertex-agent-studio-getcode/1'
    };

    const body: Record<string, unknown> = {
      contents: contents.map((c) => ({
        role: c.role === 'model' ? 'model' : 'user',
        parts: c.parts
      }))
    };

    if (options.googleSearch) body.tools = [{ googleSearch: {} }];
    applyFunctionTools(body, options);

    if (options.systemInstruction) {
      body.systemInstruction = {
        parts: [{ text: options.systemInstruction }]
      };
    }

    const generationConfig: Record<string, unknown> = {};
    if (options.temperature !== undefined) generationConfig.temperature = options.temperature;
    if (options.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = options.maxOutputTokens;
    if (options.responseMimeType) generationConfig.responseMimeType = options.responseMimeType;
    if (options.responseSchema) generationConfig.responseSchema = options.responseSchema;
    if (thinkingConfig) {
      // Send only the camelCase field: the API treats thinkingConfig and
      // thinking_config as one oneof and rejects a request that sets both (400).
      generationConfig.thinkingConfig = {
        thinkingLevel: thinkingConfig.thinkingLevel,
        thinkingBudget: thinkingConfig.thinkingBudget
      };
    }

    if (Object.keys(generationConfig).length > 0) {
      body.generationConfig = generationConfig;
    }

    const callApi = async (targetModel: string) => {
      let url = '';
      if (auth.type === 'vertex') {
        const host = this.location === 'global' ? 'aiplatform.googleapis.com' : `${this.location}-aiplatform.googleapis.com`;
        url = `https://${host}/v1/projects/${auth.project}/locations/${this.location}/publishers/google/models/${targetModel}:generateContent`;
        headers.Authorization = `Bearer ${auth.tokenOrKey}`;
      } else {
        url = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${auth.tokenOrKey}`;
      }

      const timeoutMs = Math.max(1, Math.min(60_000, options.deadlineMs ?? 60_000));
      return fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        // Fixed Google endpoints; credentials must never bounce.
        redirect: 'error',
        signal: options.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs)
      });
    };

    let apiResult = await readGeminiResponse(await callApi(model));

    // Fall back when the model is not available (404) on either endpoint, e.g. a model the
    // Developer API has retired for new keys, or when Vertex rate-limits it (429). Auth failures
    // (401/403) never switch models. A pinned exactModel call never switches either: the
    // failure surfaces instead of an answer from a different model.
    if (!options.exactModel && !apiResult.ok && (apiResult.status === 404 || (apiResult.status === 429 && auth.type === 'vertex'))) {
      let fallbackModel = 'gemini-3.8-flash';
      if (model.includes('carbon')) {
        fallbackModel = 'gemini-4-argon';
      } else if (model.includes('argon') || model.includes('pro')) {
        fallbackModel = 'gemini-3.8-flash';
      } else if (model.includes('hydrogen') || model.includes('neon') || model.includes('flash')) {
        fallbackModel = 'gemini-3.8-flash';
      }
      if (fallbackModel === model) fallbackModel = 'gemini-2.5-flash';
      logEvent('warn', 'gemini_model_fallback', { model, status: apiResult.status, fallbackModel });
      apiResult = await readGeminiResponse(await callApi(fallbackModel));
      if (!apiResult.ok && (apiResult.status === 404 || apiResult.status === 429) && fallbackModel !== 'gemini-2.5-flash') {
        logEvent('warn', 'gemini_model_fallback', { model: fallbackModel, status: apiResult.status, fallbackModel: 'gemini-2.5-flash' });
        apiResult = await readGeminiResponse(await callApi('gemini-2.5-flash'));
      }
    }
    if (!apiResult.ok) {
      const msg = apiResult.data?.error?.message || (apiResult.text ? apiResult.text.slice(0, 300) : `HTTP ${apiResult.status}: ${apiResult.statusText}`);
      const err: ErrorWithStatus = new Error(`Gemini API Error (${apiResult.status}): ${msg}`);
      err.status = apiResult.status;
      err.statusCode = apiResult.status;
      throw err;
    }

    const data = apiResult.data;
    if (!data) {
      const err: ErrorWithStatus = new Error(`Gemini API returned non-JSON response (${apiResult.status})`);
      err.status = apiResult.status;
      err.statusCode = apiResult.status;
      throw err;
    }

    const candidate = data.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    const textPart = parts.map((part) => part.text ?? '').join('');
    const functionCalls = parts
      .filter((part): part is GeminiApiCandidatePart & { functionCall: { name: string; args?: Record<string, unknown> } } => Boolean(part.functionCall))
      .map((part): GeminiFunctionCall => {
        const call: GeminiFunctionCall = { name: part.functionCall.name, args: part.functionCall.args ?? {} };
        if (part.thoughtSignature) call.thoughtSignature = part.thoughtSignature;
        return call;
      });
    const usage = data.usageMetadata
      ? {
          promptTokens: data.usageMetadata.promptTokenCount,
          candidatesTokens: data.usageMetadata.candidatesTokenCount
        }
      : undefined;

    return {
      text: textPart,
      usage,
      groundingMetadata: candidate?.groundingMetadata,
      functionCalls,
      ...(typeof data.modelVersion === 'string' && data.modelVersion ? { modelVersion: data.modelVersion } : {}),
    };
  }
}
