/**
 * Lazy media retrieval routes (#579), moved out of api.ts (#270) with no behavior change: the owner
 * descriptor, download and thumbnail routes by (chatId, messageId), and the download route that
 * redeems the scoped, expiring reference they issue.
 */
import type { Context, Hono } from 'hono';
import {
  MEDIA_ERROR_HTTP_STATUS,
  MediaReferenceError,
  MediaRetrievalError,
  mediaAffordance,
  safeMediaFileName,
  verifyMediaReference,
} from '../domain/media-descriptor';
import type { ApiDependencies } from './api';
import type { DashboardAuth } from './dashboard-auth';

export type MediaRetrievalRouteDeps = Pick<ApiDependencies, 'mediaRetrieval' | 'memoryStore' | 'whatsappClient'>;

export interface MediaRetrievalRouteContext {
  /** The configured dashboard token; with none set, the owner media routes stay open. */
  dashboardToken: string;
  isVerifiedDashboardOwner: DashboardAuth;
}

/** #579: typed media failures map to their HTTP status; anything else is a retryable 503. */
function mediaErrorResponse(c: Context, error: unknown) {
  if (error instanceof MediaRetrievalError) {
    return c.json({ status: error.code, message: error.message }, MEDIA_ERROR_HTTP_STATUS[error.code]);
  }
  return c.json({ status: 'transport_unavailable', message: 'Media retrieval failed' }, 503);
}

export function registerMediaRetrievalRoutes(app: Hono, deps: MediaRetrievalRouteDeps, context: MediaRetrievalRouteContext): void {
  const { dashboardToken, isVerifiedDashboardOwner } = context;
  // #579: lazy media retrieval. The dashboard viewer and external agents share
  // one path: owner routes fetch by (chatId, messageId); the download route
  // redeems the scoped, expiring reference those fetches issue. Retrieval
  // material (media keys, CDN paths) never appears in any response.
  const mediaOwnerOk = (c: Context): boolean => !dashboardToken.trim() || isVerifiedDashboardOwner(c);
  const canonicalMediaChatId = async (raw: string): Promise<string> =>
    deps.whatsappClient?.canonicalizeJid ? deps.whatsappClient.canonicalizeJid(raw) : raw;

  app.get('/api/chats/:chatId/messages/:messageId/media', async (c) => {
    if (!deps.mediaRetrieval) return c.json({ error: 'Media retrieval is not configured' }, 503);
    if (!mediaOwnerOk(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const chatId = await canonicalMediaChatId(c.req.param('chatId'));
    const descriptor = deps.memoryStore.getMediaDescriptor(chatId, c.req.param('messageId'));
    if (!descriptor) return c.json({ status: 'not_media', message: 'This message carries no downloadable media' }, 404);
    return c.json({
      ...mediaAffordance(descriptor),
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
  });

  app.post('/api/chats/:chatId/messages/:messageId/media', async (c) => {
    if (!deps.mediaRetrieval) return c.json({ error: 'Media retrieval is not configured' }, 503);
    if (!mediaOwnerOk(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const chatId = await canonicalMediaChatId(c.req.param('chatId'));
    const messageId = c.req.param('messageId');
    try {
      const result = await deps.mediaRetrieval.downloadMessageMedia(chatId, messageId);
      const reference = deps.mediaRetrieval.issueReference(chatId, messageId);
      return c.json({
        status: 'ready',
        chatId, messageId,
        kind: result.descriptor.kind,
        ...(result.descriptor.mimetype ? { mimetype: result.descriptor.mimetype } : {}),
        ...(result.descriptor.fileName ? { fileName: result.descriptor.fileName } : {}),
        sizeBytes: result.bytes,
        sha256: result.sha256,
        fromCache: result.fromCache,
        download: { path: reference.path, expiresAt: reference.expiresAt },
      });
    } catch (error) {
      return mediaErrorResponse(c, error);
    }
  });

  app.get('/api/chats/:chatId/messages/:messageId/media/thumbnail', async (c) => {
    if (!deps.mediaRetrieval) return c.json({ error: 'Media retrieval is not configured' }, 503);
    if (!mediaOwnerOk(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const chatId = await canonicalMediaChatId(c.req.param('chatId'));
    const thumbnail = deps.mediaRetrieval.readThumbnail(chatId, c.req.param('messageId'));
    if (!thumbnail) return c.json({ error: 'No thumbnail for this message' }, 404);
    return new Response(new Uint8Array(thumbnail), {
      headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, no-store' },
    });
  });

  app.get('/api/media/download', async (c) => {
    if (!deps.mediaRetrieval) return c.json({ error: 'Media retrieval is not configured' }, 503);
    const ref = c.req.query('ref') ?? '';
    let claims;
    try {
      claims = verifyMediaReference(deps.mediaRetrieval.getReferenceSecret(), ref);
    } catch (error) {
      if (error instanceof MediaReferenceError) {
        return c.json({ error: error.reason === 'expired' ? 'Media reference expired' : 'Invalid media reference' },
          error.reason === 'expired' ? 410 : 403);
      }
      return c.json({ error: 'Invalid media reference' }, 403);
    }
    try {
      const result = await deps.mediaRetrieval.downloadMessageMedia(claims.chatId, claims.messageId, { allowRemoteUrl: true });
      // #506: bytes held only by the durable tier go out as a short-lived signed URL.
      if (result.remoteUrl) {
        return new Response(null, { status: 302, headers: { location: result.remoteUrl, 'cache-control': 'private, no-store' } });
      }
      const fileName = safeMediaFileName(result.descriptor.fileName, result.descriptor.kind, result.descriptor.mimetype);
      const contentType = result.descriptor.mimetype?.split(';')[0] ?? 'application/octet-stream';
      const headers = new Headers({
        'content-type': contentType,
        'content-disposition': `attachment; filename="${fileName}"`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'accept-ranges': 'bytes',
      });
      const range = c.req.header('range');
      const file = Bun.file(result.path);
      const rangeMatch = range ? /^bytes=(\d+)-(\d*)$/.exec(range.trim()) : null;
      if (rangeMatch) {
        const start = Number(rangeMatch[1]);
        const end = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), result.bytes - 1) : result.bytes - 1;
        if (start > end || start >= result.bytes) {
          headers.set('content-range', `bytes */${result.bytes}`);
          return new Response(null, { status: 416, headers });
        }
        headers.set('content-range', `bytes ${start}-${end}/${result.bytes}`);
        headers.set('content-length', String(end - start + 1));
        return new Response(file.slice(start, end + 1), { status: 206, headers });
      }
      headers.set('content-length', String(result.bytes));
      return new Response(file, { headers });
    } catch (error) {
      return mediaErrorResponse(c, error);
    }
  });
}
