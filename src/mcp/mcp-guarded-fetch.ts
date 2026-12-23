import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  checkOutboundUrlDeliverable,
  discardBody,
  pinnedSender,
  reportSsrfBlock,
  type DnsLookup,
  type GuardedSender,
} from '../security/ssrf-guard';

/** #270: the SSRF-guarded fetch the MCP client transports use, split out of client-manager.ts. */

export const MCP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [name, value] of new Headers(headers).entries()) out[name] = value;
  return out;
}

export async function bodyToString(body: BodyInit | null | undefined): Promise<string | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  // MCP JSON-RPC bodies are JSON text; anything else is refused rather
  // than silently mangled on the pinned transport.
  throw new TypeError('MCP guarded fetch supports text request bodies only');
}

export function toReadableStream(body: AsyncIterable<Uint8Array> | null): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  const iterator = body[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) {
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    async cancel() {
      await iterator.return?.().catch(() => undefined);
    }
  });
}

/**
 * The pinned sender hands back the raw wire bytes, so a compressed body must be decoded here
 * before the SDK parses JSON or SSE from it (fetch used to do this). Only the single codings
 * fetch itself decodes are accepted; anything else fails closed instead of reaching the parser
 * as opaque bytes. Cancelling the decoded stream also tears down the source body.
 */
export function decodeContentEncoding(
  body: AsyncIterable<Uint8Array> | null,
  contentEncoding: string | null | undefined,
): AsyncIterable<Uint8Array> | null {
  const coding = (contentEncoding ?? '').trim().toLowerCase();
  if (!body || coding === '' || coding === 'identity') return body;
  const factory = coding === 'gzip' || coding === 'x-gzip' ? createGunzip
    : coding === 'deflate' ? createInflate
    : coding === 'br' ? createBrotliDecompress
    : null;
  if (!factory) throw new TypeError(`MCP endpoint used an unsupported Content-Encoding: ${coding.slice(0, 40)}`);
  const source = Readable.from(body, { objectMode: false });
  const decoder = factory();
  source.on('error', (err) => decoder.destroy(err));
  decoder.on('close', () => source.destroy());
  source.pipe(decoder);
  return decoder;
}

export const DECODED_HEADERS_DROPPED = new Set(['content-encoding', 'content-length']);

export function hostOfUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

export interface McpGuardedFetchOptions {
  dnsLookupImpl?: DnsLookup;
  senderImpl?: GuardedSender;
  logSink?: (line: string) => void;
}

/**
 * Fetch for MCP HTTP/SSE transports under the SSRF guard (#222). MCP
 * server URLs are operator configuration and local servers are
 * legitimate, so the guard runs in metadata-only mode: private and
 * loopback destinations stay allowed, cloud-metadata and link-local
 * destinations never are. Every request — including the message
 * endpoint an SSE server hands back — is re-validated (literal + DNS
 * deliverability) and connected only to guard-validated addresses
 * (pinning parity with guardedFetch surfaces). Redirects are refused
 * so JSON-RPC traffic and its auth headers cannot bounce.
 */
export function createMcpGuardedFetch(options: McpGuardedFetchOptions = {}): typeof fetch {
  const sender = options.senderImpl ?? pinnedSender;
  const guarded = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = headersToRecord(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = await bodyToString(init?.body ?? (input instanceof Request ? await input.clone().text() : undefined));
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? new AbortController().signal;

    const deliverable = await checkOutboundUrlDeliverable(url, {
      blockMode: 'metadata-only',
      allowHttp: true,
      lookupImpl: options.dnsLookupImpl
    });
    if (!deliverable.ok) {
      reportSsrfBlock('mcp-client', deliverable.reason, hostOfUrl(url), options.logSink);
      throw new Error(`MCP endpoint blocked by SSRF guard: ${deliverable.message}`);
    }

    const response = await sender({
      url: deliverable.url,
      addresses: deliverable.addresses,
      host: deliverable.host,
      isIpLiteral: deliverable.isIpLiteral,
      method,
      headers,
      body,
      signal
    });

    if (MCP_REDIRECT_STATUSES.has(response.status) && response.headers.get('location')) {
      await discardBody(response.body);
      throw new TypeError('MCP endpoint attempted a redirect, which is not allowed');
    }

    const nullBody = NULL_BODY_STATUSES.has(response.status);
    if (nullBody) await discardBody(response.body);
    const contentEncoding = response.headers.get('content-encoding');
    let decoded: AsyncIterable<Uint8Array> | null = null;
    if (!nullBody) {
      try {
        decoded = decodeContentEncoding(response.body, contentEncoding);
      } catch (err) {
        await discardBody(response.body);
        throw err;
      }
    }
    const encoded = !nullBody && decoded !== response.body;
    return new Response(nullBody ? null : toReadableStream(decoded), {
      status: response.status,
      statusText: response.statusText ?? '',
      headers: response.headerEntries
        ? response.headerEntries
          .filter(([name]) => !encoded || !DECODED_HEADERS_DROPPED.has(name.toLowerCase()))
          .map(([name, value]): [string, string] => [name, value])
        : undefined
    });
  };
  return guarded;
}
