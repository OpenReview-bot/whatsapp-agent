/**
 * Owner send routes, moved out of api.ts (#270) with no behavior change: dashboard text replies,
 * voice notes in the assistant's voice, files from the media store (#584), the bounded media outbox
 * upload and stickers, each through the send ledger with an Idempotency-Key.
 */
import type { ApiDependencies } from './api';
import { createHash } from 'node:crypto';
import { type Hono, type Context } from 'hono';
import {
  decodeStickerBase64,
  readRequestBodyTextWithCap,
  readRequestBodyBytesWithCap,
  MediaTooLargeError,
} from '../agent/media-bounds';
import {
  admitMedia,
  mediaOutboxDir,
  MediaRefusalError,
  resolveMediaRoots,
  writeOutboxFile,
  type MediaDescriptor,
} from '../media/media-store';
import type { SendIntentService } from '../domain/send-intent-service';
import { isRecord } from '../domain/sqlite-values';
import { normalizeIdempotencyKey } from '../domain/idempotency-receipts';
import { respondIdempotent, runIdempotent } from './idempotency';

/** What the owner send routes read from createApiServer. */
export interface OwnerSendRoutesContext {
  /** The send-intent service, built on first use. */
  getDelivery: () => SendIntentService;
  /** The workspace data directory that holds the media outbox. */
  getWorkspaceDataDir: () => string;
  idempotency: ReturnType<ApiDependencies['memoryStore']['getIdempotencyReceipts']>;
  /** The owner's idempotency scope: one key space per browser session. */
  ownerScope: (c: Context) => string;
  /** Expires held drafts once a human send for the chat is accepted. */
  supersedeHeldDraftsAfterHumanSend: (chatId: string, state: string, createdAt: number) => void;
}

/** Registers the owner text, voice, file, outbox upload and sticker send routes. */
export function registerOwnerSendRoutes(app: Hono, deps: ApiDependencies, context: OwnerSendRoutesContext) {
  const { getDelivery, getWorkspaceDataDir, idempotency, ownerScope, supersedeHeldDraftsAfterHumanSend } = context;
  app.post('/api/chats/:chatId/messages', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body = await c.req.json().catch(() => ({}));
    const messageText = String(body.text ?? '');
    const replyToMessageId = body.replyToMessageId ? String(body.replyToMessageId) : undefined;

    if (!messageText.trim()) return c.json({ error: 'Text is required' }, 400);

    const sourceRevision = Number(body.sourceRevision ?? 1);
    const keyInfo = normalizeIdempotencyKey(
      body.clientMutationId !== undefined && body.clientMutationId !== null
        ? String(body.clientMutationId)
        : c.req.header('Idempotency-Key'),
    );
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/messages`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, text: messageText, replyToMessageId, sourceRevision },
      chatId,
      route: 'POST /api/chats/:chatId/messages',
    }, async () => {
      try {
        const result = await getDelivery().sendText({
          sourceKind: 'ui',
          sourceId: keyInfo.key ?? crypto.randomUUID(),
          sourceRevision,
          actionKind: 'text',
          chatId,
          text: messageText,
          replyToMessageId,
          policyRevision: 1
        });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, result.intent.state, result.intent.createdAt);
        const payload = {
          success,
          intentId: result.intent.id,
          state: result.intent.state,
          message: result.message,
          needsReconciliation: result.intent.state === 'uncertain',
          ...(result.metaError ? { metaError: result.metaError, error: result.metaError.summary } : {})
        };
        return { status: success ? 200 : 202, body: payload };
      } catch (error: unknown) {
      if (error instanceof Error && error.name === 'ReplyTargetNotFoundError') {
        return { status: 422, body: { error: error.message, code: 'reply_target_not_found' }, store: false };
      }
        const msg = error instanceof Error ? error.message : String(error);
        const name = error instanceof Error ? error.name : '';
        if (name === 'SendIntentConflictError') {
          return { status: 409, body: { error: msg, code: 'idempotency_conflict' }, store: false };
        }
        return { status: 500, body: { error: msg } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // Owner-sent voice note in the assistant's configured voice, through the same send ledger,
  // rate limits and audit trail as the agent's own voice replies.
  app.post('/api/chats/:chatId/voice', async (c) => {
    if (!deps.whatsappClient && !deps.sendIntents) return c.json({ error: 'Voice notes are not available in this runtime' }, 503);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const body: unknown = await c.req.json().catch(() => null);
    // #584: text (synthesized) XOR mediaRef (allowlisted audio → PTT).
    const mediaRef = isRecord(body) && typeof body.mediaRef === 'string' && body.mediaRef.trim() ? body.mediaRef : undefined;
    const textValue = isRecord(body) && typeof body.text === 'string' ? body.text : undefined;
    const hasText = textValue !== undefined && textValue.trim().length > 0;
    if (!isRecord(body) || (mediaRef === undefined) === !hasText ||
        (textValue !== undefined && textValue.length > 2000)) {
      return c.json({ error: 'Provide exactly one of text (up to 2000 characters) or mediaRef' }, 400);
    }
    if (!mediaRef && !deps.voiceSynthesizer?.available) {
      return c.json({ error: deps.voiceSynthesizer?.unavailableReason ?? 'Voice synthesis is not available in this runtime' }, 503);
    }
    const voiceText = hasText && textValue !== undefined ? textValue : '';
    let voiceMedia: MediaDescriptor | undefined;
    if (mediaRef) {
      try {
        voiceMedia = await admitMedia(mediaRef, resolveMediaRoots(getWorkspaceDataDir()), { forVoice: true });
      } catch (error) {
        if (error instanceof MediaRefusalError) return c.json({ error: error.message, code: error.code }, 400);
        throw error;
      }
    }
    const replyToMessageId = typeof body.replyToMessageId === 'string' ? body.replyToMessageId : undefined;
    const keyInfo = normalizeIdempotencyKey(
      typeof body.clientMutationId === 'string' && body.clientMutationId.trim()
        ? body.clientMutationId
        : c.req.header('Idempotency-Key'),
    );
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/voice`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, text: voiceText, mediaRef: voiceMedia?.ref, replyToMessageId },
      chatId,
      route: 'POST /api/chats/:chatId/voice',
    }, async () => {
      try {
        const result = await getDelivery().sendVoice({
          sourceKind: 'ui', sourceId: keyInfo.key ?? crypto.randomUUID(), sourceRevision: 1, actionKind: 'voice', chatId, text: voiceText,
          ...(voiceMedia ? { media: voiceMedia } : {}),
          replyToMessageId,
          policyRevision: 1,
        });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, result.intent.state, result.intent.createdAt);
        const payload = {
          success,
          intentId: result.intent.id,
          state: result.intent.state,
          message: result.message,
          ...(result.media ? { media: result.media } : {}),
          ...(result.metaError ? { metaError: result.metaError, error: result.metaError.summary } : {})
        };
        return { status: success ? 200 : 202, body: payload };
      } catch (error: unknown) {
      if (error instanceof Error && error.name === 'ReplyTargetNotFoundError') {
        return { status: 422, body: { error: error.message, code: 'reply_target_not_found' }, store: false };
      }
        const msg = error instanceof Error ? error.message : String(error);
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: msg, code: 'idempotency_conflict' }, store: false };
        }
        return { status: 500, body: { error: msg } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // #584: owner-sent file (document/image/audio) from the allowlisted media
  // store, through the same send ledger, rate limits and audit trail.
  app.post('/api/chats/:chatId/media', async (c) => {
    if (!deps.whatsappClient && !deps.sendIntents) return c.json({ error: 'Media sends are not available in this runtime' }, 503);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.mediaRef !== 'string' || !body.mediaRef.trim()) {
      return c.json({ error: 'mediaRef is required' }, 400);
    }
    const caption = typeof body.caption === 'string' ? body.caption : '';
    if (caption.length > 1024) return c.json({ error: 'Caption must be at most 1024 characters' }, 400);
    const replyToMessageId = typeof body.replyToMessageId === 'string' ? body.replyToMessageId : undefined;
    let media: MediaDescriptor;
    try {
      media = await admitMedia(body.mediaRef, resolveMediaRoots(getWorkspaceDataDir()));
    } catch (error) {
      if (error instanceof MediaRefusalError) return c.json({ error: error.message, code: error.code }, 400);
      throw error;
    }
    const keyInfo = normalizeIdempotencyKey(
      typeof body.clientMutationId === 'string' && body.clientMutationId.trim()
        ? body.clientMutationId
        : c.req.header('Idempotency-Key'),
    );
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/media`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, mediaRef: media.ref, sha256: media.sha256, caption, replyToMessageId },
      chatId,
      route: 'POST /api/chats/:chatId/media',
    }, async () => {
      try {
        const result = await getDelivery().sendDocument({
          sourceKind: 'ui', sourceId: keyInfo.key ?? crypto.randomUUID(), sourceRevision: 1,
          actionKind: 'document', chatId, text: caption, media, replyToMessageId, policyRevision: 1,
        });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, result.intent.state, result.intent.createdAt);
        return {
          status: success ? 200 : 202,
          body: {
            success, intentId: result.intent.id, state: result.intent.state, message: result.message,
            ...(result.media ? { media: result.media } : {}),
            ...(result.metaError ? { metaError: result.metaError, error: result.metaError.summary } : {}),
          },
        };
      } catch (error: unknown) {
      if (error instanceof Error && error.name === 'ReplyTargetNotFoundError') {
        return { status: 422, body: { error: error.message, code: 'reply_target_not_found' }, store: false };
      }
        const msg = error instanceof Error ? error.message : String(error);
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: msg, code: 'idempotency_conflict' }, store: false };
        }
        return { status: 500, body: { error: msg } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // #584: bounded upload into the media outbox; the returned mediaRef is
  // what MCP/REST sends reference. Bytes are capped during transfer and the
  // content must sniff as a supported type before anything is stored.
  app.post('/api/media/outbox', async (c) => {
    const outbox = mediaOutboxDir(getWorkspaceDataDir());
    if (!outbox) return c.json({ error: 'Media outbox is not available in this runtime' }, 503);
    const name = c.req.query('name') ?? '';
    const cap = 100 * 1024 * 1024;
    if (Number(c.req.header('content-length') ?? 0) > cap) return c.json({ error: 'Upload too large' }, 413);
    let bytes: Buffer;
    try {
      bytes = await readRequestBodyBytesWithCap(c.req.raw, cap);
    } catch (error) {
      return c.json({ error: 'Upload too large' }, error instanceof MediaTooLargeError ? 413 : 400);
    }
    try {
      const descriptor = await writeOutboxFile(outbox, name, bytes);
      return c.json({ mediaRef: descriptor.ref, kind: descriptor.kind, mimetype: descriptor.mimetype, sizeBytes: descriptor.sizeBytes }, 201);
    } catch (error) {
      if (error instanceof MediaRefusalError) {
        return c.json({ error: error.message, code: error.code }, error.code === 'too_large' ? 413 : 400);
      }
      throw error;
    }
  });

  app.post('/api/chats/:chatId/stickers', async (c) => {
    if (!deps.whatsappClient || deps.transportMode === 'meta-cloud') {
      return c.json({ error: 'Sticker delivery requires Baileys transport' }, 503);
    }
    const maxBody = 144_000;
    if (Number(c.req.header('content-length') ?? 0) > maxBody) return c.json({ error: 'Sticker request too large' }, 413);
    let payload: unknown;
    try {
      payload = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, maxBody));
    } catch (err) {
      return c.json({ error: 'Invalid sticker request' }, err instanceof MediaTooLargeError ? 413 : 400);
    }
    if (typeof payload !== 'object' || payload === null ||
        !('stickerBase64' in payload) || typeof payload.stickerBase64 !== 'string' || !decodeStickerBase64(payload.stickerBase64) ||
        !('clientMutationId' in payload) || typeof payload.clientMutationId !== 'string' ||
        !payload.clientMutationId.trim() || payload.clientMutationId.length > 128) {
      return c.json({ error: 'A valid WebP sticker and client mutation ID are required' }, 400);
    }
    const stickerBase64 = payload.stickerBase64;
    const clientMutationId = payload.clientMutationId;
    const chatId = await deps.whatsappClient.canonicalizeJid(c.req.param('chatId'));
    const keyInfo = normalizeIdempotencyKey(clientMutationId);
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/stickers`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: {
        chatId,
        stickerSha256: createHash('sha256').update(stickerBase64).digest('hex'),
      },
      chatId,
      route: 'POST /api/chats/:chatId/stickers',
    }, async () => {
      try {
        const result = await getDelivery().sendSticker({
          sourceKind: 'ui', sourceId: clientMutationId, sourceRevision: 1,
          actionKind: 'sticker', chatId, text: '[Sticker]', stickerBase64, policyRevision: 1,
        });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        const response = { success, intentId: result.intent.id, state: result.intent.state, message: result.message };
        return { status: success ? 200 : 202, body: response };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Sticker delivery failed';
        if (err instanceof Error && err.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: message, code: 'idempotency_conflict' }, store: false };
        }
        return { status: 500, body: { error: message } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });
}
