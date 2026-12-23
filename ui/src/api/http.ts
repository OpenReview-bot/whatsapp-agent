import { record, type ResponseContract } from './response-contracts';

/**
 * The shared HTTP layer of the UI API client: the base path, the typed error, response checks and
 * the brand-scoped request helper (split out of client.ts for #270).
 */

export const BASE_URL = '/api';

/** WA-026: HTTP failures carry their status so callers can classify them (401 vs 503 vs offline). */
export class ApiError extends Error {
  readonly status?: number;
  /** Machine-readable error code from the response body, when the API sent one. */
  readonly code?: string;

  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export async function handleResponse<T>(res: Response, fallbackError: string, matches: ResponseContract<T>): Promise<T> {
  const contentType = res.headers.get('content-type') ?? '';
  if (!res.ok) {
    const errorBody: unknown = await res.json().catch(() => null);
    const error = record(errorBody) ? errorBody.error : undefined;
    const message = record(errorBody) ? errorBody.message : undefined;
    throw new ApiError(
      (typeof error === 'string' && error) || (typeof message === 'string' && message) || fallbackError,
      res.status,
      typeof error === 'string' && error ? error : undefined,
    );
  }
  if (contentType && !contentType.includes('application/json')) {
    throw new ApiError(`${fallbackError} (unexpected ${contentType.split(';')[0]} response)`, res.status);
  }
  const value: unknown = await res.json();
  if (!matches(value)) throw new ApiError(`${fallbackError} (invalid response body)`, res.status);
  return value;
}

export interface BrandScope { brandId: string; token?: string }
export interface BrandSourceInput { type: 'faq' | 'text' | 'csv'; authority: 'official' | 'working' | 'external'; locator: string; content: string }

export async function brandRequest<T>(scope: BrandScope, path: string, matches: ResponseContract<T>, method = 'GET', body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (scope.token) headers['X-Agent-Owner-Token'] = scope.token;
  const response = await fetch(path, {
    method, cache: 'no-store',
    credentials: 'include',
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return handleResponse(response, 'Customization request failed', matches);
}

export const brandPath = (scope: BrandScope, suffix: string) => `${BASE_URL}/brands/${encodeURIComponent(scope.brandId)}${suffix}`;

export const isRecordObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
