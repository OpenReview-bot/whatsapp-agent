import type { Context } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read a funnel JSON body with a byte cap (#446). The declared
 * Content-Length is only a pre-check (chunked bodies carry none), so
 * the actual bytes are capped while streaming, before parsing.
 */
export async function readFunnelJson(
  c: Context,
  maxBytes: number
): Promise<{ tooLarge: boolean; body: Record<string, unknown> | null }> {
  try {
    const parsed: unknown = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, maxBytes));
    if (!isRecordValue(parsed)) return { tooLarge: false, body: null };
    return { tooLarge: false, body: parsed };
  } catch (err) {
    return { tooLarge: err instanceof MediaTooLargeError, body: null };
  }
}

