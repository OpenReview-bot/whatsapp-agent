import { explainMetaHttpFailure, type MetaErrorExplanation } from './meta-error';

/** Error types for the Meta Cloud API transport and bounded reads of failed Graph responses. */

/** A template list/sync failure. The message never carries provider bodies or tokens. */
export class MetaCloudTemplateSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetaCloudTemplateSyncError';
  }
}

/** A media download failed. The message never carries URLs, tokens or provider bodies. */
export class MetaCloudMediaError extends Error {
  /** #413: classified Meta explanation when a Graph call (the media lookup) failed. */
  readonly metaError?: MetaErrorExplanation;
  constructor(message: string, readonly reason: 'too_large' | 'unavailable' | 'invalid', metaError?: MetaErrorExplanation) {
    super(message);
    this.name = 'MetaCloudMediaError';
    if (metaError) this.metaError = metaError;
  }
}

/**
 * #259: the transport proved that no customer-visible message was sent (for example
 * the media upload failed before the message call). The S01 ledger may retry it.
 */
export class MetaCloudNotSentError extends Error {
  readonly code = 'WHATSAPP_NOT_SENT';
  /** #413: classified Meta explanation when a Graph call failed before the message call. */
  readonly metaError?: MetaErrorExplanation;
  constructor(message: string, metaError?: MetaErrorExplanation) {
    super(message);
    this.name = 'MetaCloudNotSentError';
    if (metaError) this.metaError = metaError;
  }
}

export class MetaCloudTransportError extends Error {
  readonly code = 'WHATSAPP_ACCEPTANCE_AMBIGUOUS';
  /**
   * #413: bounded, scrubbed Meta error explanation (code/subcode/fbtrace_id,
   * classification, operator summary) when Meta returned an error envelope.
   * The message stays free of raw provider bodies, tokens and user data.
   */
  readonly metaError?: MetaErrorExplanation;
  constructor(message = 'Meta Cloud API acceptance could not be confirmed', metaError?: MetaErrorExplanation) {
    super(message);
    this.name = 'MetaCloudTransportError';
    if (metaError) this.metaError = metaError;
  }
}

/** #413: operator-facing suffix quoting Meta's identifiers for support, from scrubbed fields only. */
export function metaErrorSuffix(explanation: MetaErrorExplanation): string {
  const code = explanation.code !== undefined
    ? `Meta code ${explanation.code}${explanation.subcode !== undefined ? `/${explanation.subcode}` : ''}`
    : '';
  const trace = explanation.fbtraceId ? `trace ${explanation.fbtraceId}` : '';
  const parts = [code, trace].filter(Boolean);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

export const MAX_ERROR_BODY_BYTES = 65_536;

/** Read at most `maxBytes` from a Response body without materializing oversized payloads. */
export async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string | undefined> {
  const declaredLength = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancellation errors on oversized responses.
    }
    return undefined;
  }
  const stream = response.body;
  if (!stream) {
    const text = await response.text();
    return text.length <= maxBytes ? text : undefined;
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

/** #413: explain a failed Graph response from its bounded body; unreadable or oversized bodies fall back to the HTTP status. */
export async function explainFailedResponse(response: Response): Promise<MetaErrorExplanation> {
  let bodyText: string | undefined;
  try {
    bodyText = await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES);
  } catch {
    bodyText = undefined;
  }
  return explainMetaHttpFailure(response.status, bodyText);
}
