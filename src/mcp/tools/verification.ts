import { normalizePhoneToChatId } from '../../crm/phone';
import { VERIFICATION_STATUSES, type VerificationStatus } from '../../domain/whatsapp-verification-store';
import {
  optionalString,
  type McpToolDefinition,
} from '../tool-registry';

// #493: operator access to onWhatsApp verification. Reads report the
// cached verdict and cache health; the recheck tool runs one live,
// rate-guarded check. On Meta Cloud every live answer is honestly
// `unsupported` — the Cloud API validates recipients server-side and
// offers no registration lookup.
export const verificationTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_get_verification_stats',
    description: 'OnWhatsApp verification cache health: whether the transport supports registration checks (Baileys yes, Meta Cloud no), whether the gate is enabled, cached verdict counts (on WhatsApp / not on WhatsApp / fresh / stale / with captured LID), and runtime counters (live checks, batches, cache hits, unknowns, probe failures, circuit-breaker state).',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const verification = ctx.getDelivery().verificationRef();
      if (!verification) throw new Error('WhatsApp verification is not configured in this runtime');
      return verification.stats();
    },
  },
  {
    name: 'whatsapp_get_contact_verification',
    description: 'The cached onWhatsApp verdict for one contact (status on_whatsapp or not_on_whatsapp, source, checked/expiry times, captured LID, failure streak) without triggering a live check. A null record means the number was never verified.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'Contact chat id (e.g. 201001234567@s.whatsapp.net)' },
        phone: { type: 'string', description: 'Phone number in any format, when no chat id is known' },
      },
    },
    handler: async (args, ctx) => {
      const verification = ctx.getDelivery().verificationRef();
      if (!verification) throw new Error('WhatsApp verification is not configured in this runtime');
      const chatId = resolveChatId(args);
      const record = verification.peek(chatId);
      return {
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
          fresh: record.expiresAt > Date.now(),
          checkCount: record.checkCount,
          consecutiveFailures: record.consecutiveFailures,
        } : null,
      };
    },
  },
  {
    name: 'whatsapp_recheck_whatsapp_number',
    description: 'Run one live onWhatsApp registration check for a number, bypassing the cache (still rate-guarded and batched). Returns on_whatsapp, not_on_whatsapp, or unknown when the check itself failed — unknown never blocks sends. Use before a first send or broadcast to a number whose verdict is stale or missing.',
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'Contact chat id (e.g. 201001234567@s.whatsapp.net)' },
        phone: { type: 'string', description: 'Phone number in any format, when no chat id is known' },
      },
    },
    handler: async (args, ctx) => {
      const verification = ctx.getDelivery().verificationRef();
      if (!verification) throw new Error('WhatsApp verification is not configured in this runtime');
      const chatId = resolveChatId(args);
      const decision = await verification.recheck(chatId);
      return { supported: verification.supported, decision };
    },
  },
  {
    name: 'whatsapp_list_verification_records',
    description: 'List cached onWhatsApp verification records (newest checks first), optionally filtered by status (on_whatsapp / not_on_whatsapp) or to stale entries only. Page with limit (1-200, default 50) and offset.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: [...VERIFICATION_STATUSES], description: 'Only records with this verdict' },
        staleOnly: { type: 'boolean', description: 'Only records past their expiry' },
        limit: { type: 'number', description: 'Page size, 1-200 (default 50)' },
        offset: { type: 'number', description: 'Page offset (default 0)' },
      },
    },
    handler: async (args, ctx) => {
      const verification = ctx.getDelivery().verificationRef();
      if (!verification) throw new Error('WhatsApp verification is not configured in this runtime');
      const statusRaw = optionalString(args.status, 'status');
      const status: VerificationStatus | undefined = statusRaw === undefined
        ? undefined
        : VERIFICATION_STATUSES.find((candidate) => candidate === statusRaw);
      if (statusRaw !== undefined && !status) {
        throw new Error(`status must be one of ${VERIFICATION_STATUSES.join(', ')}`);
      }
      const staleOnly = args.staleOnly === undefined ? false : args.staleOnly;
      if (typeof staleOnly !== 'boolean') throw new Error('staleOnly must be a boolean');
      const limit = args.limit === undefined ? 50 : args.limit;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new Error('limit must be an integer between 1 and 200');
      }
      const offset = args.offset === undefined ? 0 : args.offset;
      if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
        throw new Error('offset must be a non-negative integer');
      }
      const { records, total } = verification.list({
        ...(status ? { status } : {}),
        ...(staleOnly ? { staleBefore: Date.now() } : {}),
        limit,
        offset,
      });
      return { records, total, limit, offset };
    },
  },
];

function resolveChatId(args: Record<string, unknown>): string {
  const raw = optionalString(args.chatId, 'chatId') ?? optionalString(args.phone, 'phone');
  if (!raw || raw.length > 160) throw new Error('chatId or phone is required (1-160 characters)');
  const normalized = normalizePhoneToChatId(raw);
  if (!normalized) throw new Error('chatId or phone must be a phone number or WhatsApp chat id');
  return normalized.chatId;
}
