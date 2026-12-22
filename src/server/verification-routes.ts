import type { Hono } from 'hono';
import { normalizePhoneToChatId } from '../crm/phone';
import { isRecord } from '../domain/sqlite-values';
import type { VerificationDecision, WhatsAppVerificationService } from '../domain/whatsapp-verification';
import { readRequestBodyTextWithCap, MediaTooLargeError } from '../agent/media-bounds';

/**
 * #493: operator surface for onWhatsApp verification — cache stats, the
 * cached verdict for one contact, a manual recheck, and a bounded batch
 * check. Every response states `supported` honestly: on Meta Cloud there
 * is no registration check to run, and the surface says so instead of
 * faking a verdict.
 */

const MAX_VERIFY_BATCH = 100;
const MAX_BODY_BYTES = 64 * 1024;

function decisionJson(decision: VerificationDecision): Record<string, unknown> {
  return {
    chatId: decision.chatId,
    ...(decision.phoneDigits ? { phoneDigits: decision.phoneDigits } : {}),
    status: decision.status,
    source: decision.source,
    ...(decision.lidJid ? { lidJid: decision.lidJid } : {}),
    ...(decision.checkedAt !== undefined ? { checkedAt: decision.checkedAt } : {}),
    ...(decision.expiresAt !== undefined ? { expiresAt: decision.expiresAt } : {}),
    ...(decision.previousStatus ? { previousStatus: decision.previousStatus } : {}),
  };
}

function resolveChatId(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 160) return undefined;
  const normalized = normalizePhoneToChatId(raw.trim());
  return normalized?.chatId;
}

export function registerVerificationRoutes(app: Hono, deps: { verification: WhatsAppVerificationService }): void {
  const { verification } = deps;

  app.get('/api/verification/stats', (c) => {
    const stats = verification.stats();
    const recent = verification.list({ limit: 20 }).records.map((record) => {
      const view: Record<string, unknown> = {
        chatId: record.chatId,
        phoneDigits: record.phoneDigits,
        status: record.status,
        source: record.source,
        checkedAt: record.checkedAt,
        expiresAt: record.expiresAt,
      };
      if (record.lidJid) view.lidJid = record.lidJid;
      return view;
    });
    return c.json({ ...stats, recent });
  });

  app.get('/api/verification/contact', (c) => {
    const chatId = resolveChatId(c.req.query('chatId') ?? c.req.query('phone'));
    if (!chatId) return c.json({ error: 'chatId or phone is required' }, 400);
    const record = verification.peek(chatId);
    return c.json({
      chatId,
      supported: verification.supported,
      enabled: verification.enabled,
      record: record ? {
        phoneDigits: record.phoneDigits,
        status: record.status,
        source: record.source,
        ...(record.lidJid ? { lidJid: record.lidJid } : {}),
        checkedAt: record.checkedAt,
        expiresAt: record.expiresAt,
        fresh: record.expiresAt > verification.nowMs(),
        checkCount: record.checkCount,
        consecutiveFailures: record.consecutiveFailures,
      } : null,
    });
  });

  app.post('/api/verification/recheck', async (c) => {
    let body: unknown;
    try {
      body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, MAX_BODY_BYTES));
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'Request body is too large' }, 413);
      body = null;
    }
    const chatId = isRecord(body) ? resolveChatId(body.chatId ?? body.phone) : undefined;
    if (!chatId) return c.json({ error: 'chatId or phone is required' }, 400);
    const decision = await verification.recheck(chatId);
    return c.json({ supported: verification.supported, decision: decisionJson(decision) });
  });

  app.post('/api/verification/verify', async (c) => {
    let body: unknown;
    try {
      body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, MAX_BODY_BYTES));
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'Request body is too large' }, 413);
      body = null;
    }
    const rawList = isRecord(body) && Array.isArray(body.phones) ? body.phones : undefined;
    if (!rawList || rawList.length === 0 || rawList.length > MAX_VERIFY_BATCH) {
      return c.json({ error: `phones must be an array of 1-${MAX_VERIFY_BATCH} numbers` }, 400);
    }
    const chatIds: string[] = [];
    for (const raw of rawList) {
      const chatId = resolveChatId(raw);
      if (!chatId) return c.json({ error: 'every entry in phones must be a phone number or chat id' }, 400);
      chatIds.push(chatId);
    }
    const decisions = await verification.verifyMany(chatIds, { source: 'manual' });
    return c.json({
      supported: verification.supported,
      results: chatIds.map((chatId) => {
        const decision = decisions.get(chatId);
        return decision ? decisionJson(decision) : { chatId, status: 'unknown', source: 'fail_safe' };
      }),
    });
  });
}
