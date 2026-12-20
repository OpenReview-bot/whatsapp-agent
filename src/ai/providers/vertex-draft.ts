/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import { isRecord } from '../../domain/sqlite-values';
import type { DraftModelRequest, ObjectiveDraftModel } from './draft';

export interface VertexDraftAdapterOptions {
  readonly projectId: string;
  readonly location: string;
  /** Approved exact publisher model ID. No translation from aliases to versions is assumed. */
  readonly modelId: string;
  /** Supplied by the trusted host; the adapter never gets credentials from env, CLI, or fallback. */
  readonly getAccessToken: (signal: AbortSignal) => Promise<string>;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
}

type AdapterErrorCode = 'invalid_config' | 'invalid_request' | 'deadline' | 'token_unavailable' | 'request_failed' | 'invalid_response';

export class VertexDraftAdapterError extends Error {
  constructor(readonly code: AdapterErrorCode) {
    super(code);
    this.name = 'VertexDraftAdapterError';
  }
}

const MAX_DEADLINE_MS = 15_000;
const MAX_ENVELOPE_BYTES = 160_000;
const MAX_CANDIDATE_BYTES = 20_000;
const PROJECT = /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{6,20})$/;
const LOCATION = /^(?:global|[a-z][a-z0-9-]{1,40}[0-9])$/;
const MODEL = /^gemini-[a-z0-9][a-z0-9.-]{0,99}$/;
const BEARER = /^[a-zA-Z0-9._~+/-]+={0,2}$/;
const JSON_TYPE = /^application\/json(?:\s*;|\s*$)/i;

function fail(code: AdapterErrorCode): never { throw new VertexDraftAdapterError(code); }

function exactPathPart(value: string, pattern: RegExp): boolean {
  return typeof value === 'string' && value.trim() === value && pattern.test(value);
}

function boundedText(value: string, bytes: number): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= bytes && Buffer.byteLength(value, 'utf8') <= bytes;
}

function waitFor<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new VertexDraftAdapterError('deadline'));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    const cleanup = () => signal.removeEventListener('abort', abort);
    void Promise.resolve().then(() => {
      if (signal.aborted) fail('deadline');
      return work();
    }).then(value => { cleanup(); return resolve(value); }, (error: unknown) => { cleanup(); return reject(error); });
  });
}

function discard(response: Response): void {
  if (response.body && !response.body.locked) void response.body.cancel().catch(() => undefined);
}

async function readEnvelope(response: Response, signal: AbortSignal, assertOpen: () => void): Promise<unknown> {
  if (!response.body || !JSON_TYPE.test(response.headers.get('content-type') ?? '')) fail('invalid_response');
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_ENVELOPE_BYTES)) {
    fail('invalid_response');
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_ENVELOPE_BYTES);
  let offset = 0;
  let completed = false;
  try {
    for (;;) {
      assertOpen();
      const chunk = await waitFor(signal, () => reader.read());
      if (chunk.done) { completed = true; break; }
      if (chunk.value.byteLength > bytes.length - offset) fail('invalid_response');
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset))) as unknown;
  } finally {
    if (!completed) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function candidate(response: unknown, pinnedId: string): { text: string; actualModelId: string } {
  if (!isRecord(response) || response.modelVersion !== pinnedId
    || !Array.isArray(response.candidates) || response.candidates.length !== 1) fail('invalid_response');
  const item: unknown = response.candidates[0];
  if (!isRecord(item) || item.finishReason !== 'STOP' || !isRecord(item.content) || item.content.role !== 'model'
    || !Array.isArray(item.content.parts) || item.content.parts.length === 0) fail('invalid_response');

  const parts: string[] = [];
  for (const part of item.content.parts) {
    if (!isRecord(part) || typeof part.text !== 'string'
      || Object.keys(part).some(key => key !== 'text' && key !== 'thoughtSignature' && key !== 'thought')
      || (part.thought !== undefined && part.thought !== false)
      || (part.thoughtSignature !== undefined && typeof part.thoughtSignature !== 'string')) fail('invalid_response');
    parts.push(part.text);
  }
  const text = parts.join('');
  if (!boundedText(text, MAX_CANDIDATE_BYTES) || !text.trim()) fail('invalid_response');
  return { text, actualModelId: response.modelVersion };
}

/**
 * The Vertex implementation behind the draft slot (`draft.ts`): one Vertex
 * request with an exact publisher-model pin. The production host mounts it
 * behind explicit `VERTEX_DRAFT_*` configuration (`vertex-draft-host.ts`),
 * which supplies the access tokens through the host token supplier; the
 * adapter itself still never reads credentials from env, CLI, or fallback.
 */
export class VertexDraftAdapter implements ObjectiveDraftModel {
  readonly #options: VertexDraftAdapterOptions;
  readonly #endpoint: string;

  constructor(options: VertexDraftAdapterOptions) {
    const { projectId, location, modelId, fetch, getAccessToken } = options;
    if (!exactPathPart(projectId, PROJECT) || !exactPathPart(location, LOCATION) || !exactPathPart(modelId, MODEL)
      || typeof fetch !== 'function' || typeof getAccessToken !== 'function') fail('invalid_config');
    this.#options = Object.freeze({ projectId, location, modelId, fetch, getAccessToken });
    const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
    this.#endpoint = `https://${host}/v1/projects/${projectId}/locations/${location}/publishers/google/models/${modelId}:generateContent`;
  }

  async generateOnce(request: DraftModelRequest) {
    const { modelId, inputJson, systemInstruction, responseFormat, temperature, maxOutputTokens, deadlineMs } = request;
    if (modelId !== this.#options.modelId || responseFormat !== 'json' || temperature !== 0
      || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 2600
      || !Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > MAX_DEADLINE_MS
      || !(request.signal instanceof AbortSignal) || !boundedText(inputJson, 64_000) || !boundedText(systemInstruction, 16_000)) fail('invalid_request');

    const ends = performance.now() + deadlineMs;
    const cutoff = new AbortController();
    const signal = AbortSignal.any([request.signal, cutoff.signal]);
    const assertOpen = () => {
      if (signal.aborted || performance.now() >= ends) fail('deadline');
    };
    const timer = setTimeout(() => cutoff.abort(), deadlineMs);
    try {
      assertOpen();
      let token: string;
      try { token = await waitFor(signal, () => this.#options.getAccessToken(signal)); }
      catch { assertOpen(); fail('token_unavailable'); }
      assertOpen();
      if (!boundedText(token, 8192) || token.trim() !== token || !BEARER.test(token)) fail('token_unavailable');

      const body = JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: 'user', parts: [{ text: inputJson }] }],
        generationConfig: { candidateCount: 1, temperature, maxOutputTokens, responseMimeType: 'application/json' },
      });
      let response: Response;
      try {
        response = await waitFor(signal, async () => {
          assertOpen();
          const reply = await this.#options.fetch(this.#endpoint, {
            method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
            body,
          });
          if (signal.aborted || performance.now() >= ends) discard(reply);
          assertOpen();
          return reply;
        });
      } catch { assertOpen(); fail('request_failed'); }

      try {
        assertOpen();
        if (!response.ok || response.redirected) fail('request_failed');
        let envelope: unknown;
        try { envelope = await readEnvelope(response, signal, assertOpen); }
        catch { assertOpen(); fail('invalid_response'); }
        assertOpen();
        const result = candidate(envelope, modelId);
        assertOpen();
        return result;
      } finally {
        discard(response);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
