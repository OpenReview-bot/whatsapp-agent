import { OWNER_PERSON_ID, isNoticeSeverity } from '../../observability/notices';
import {
  type McpToolDefinition,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requiredString,
} from '../tool-registry';

/**
 * #925: operator notice center tools — parity with the cockpit bell and
 * /api/notices over the same store. Notices are metadata only; the store
 * refuses phone-like text at write time on every surface.
 */

function personIdOf(args: Record<string, unknown>): string {
  return optionalString(args.personId, 'personId') ?? OWNER_PERSON_ID;
}

function subscribersOf(args: Record<string, unknown>): string[] | undefined {
  if (args.subscribers === undefined) return undefined;
  if (!Array.isArray(args.subscribers)) {
    throw new Error('subscribers must be an array of person id strings');
  }
  const subscribers: string[] = [];
  for (const entry of args.subscribers) {
    if (typeof entry !== 'string') throw new Error('subscribers must be an array of person id strings');
    subscribers.push(entry);
  }
  return subscribers;
}

export const noticeTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_list_notices',
    description: 'List active operator notices for one person (default owner) with their per-person read state and unread count. Notices are deduped by unique key and carry metadata only — never customer text or phone numbers.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        personId: { type: 'string', description: 'Person whose inbox to list (default owner)' },
        limit: { type: 'number', description: 'Max notices to return (1-200, default 50)' },
        unreadOnly: { type: 'boolean', description: 'Only notices this person has not read' },
      },
    },
    handler: async (args, ctx) => {
      const store = ctx.memoryStore.getNoticeStore();
      const personId = personIdOf(args);
      return {
        personId,
        unreadCount: store.unreadCount(personId),
        notices: store.listForPerson(personId, {
          limit: optionalNumber(args.limit, 'limit'),
          unreadOnly: optionalBoolean(args.unreadOnly, 'unreadOnly'),
        }).map((notice) => ({
          id: notice.id, key: notice.key, kind: notice.kind, severity: notice.severity,
          title: notice.title, body: notice.body, createdAt: notice.createdAt,
          expiresAt: notice.expiresAt, role: notice.role, readAt: notice.readAt,
        })),
        summary: store.summary(),
      };
    },
  },
  {
    name: 'whatsapp_raise_notice',
    description: 'Raise a deduped operator notice routed to a responsible person plus subscribers. Born-once per unique key: re-raising the same condition+date key returns the existing notice without re-notifying; a changed condition needs a new key. Phone-like text is refused.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Unique dedup key, e.g. sla:breach-3:2026-12-27' },
        kind: { type: 'string', description: 'Lowercase notice kind slug, e.g. sla, budget, held-drafts-aging' },
        title: { type: 'string', description: 'Short metadata-only title (max 160 chars, no phone numbers)' },
        body: { type: 'string', description: 'Optional metadata-only detail (max 1000 chars, no phone numbers)' },
        severity: { type: 'string', enum: ['info', 'warning', 'critical'], description: 'Default info' },
        responsible: { type: 'string', description: 'Responsible person id (default owner)' },
        subscribers: { type: 'array', items: { type: 'string' }, description: 'Additional person ids routed a copy' },
      },
      required: ['key', 'kind', 'title'],
    },
    handler: async (args, ctx) => {
      const { notice, created } = ctx.memoryStore.getNoticeStore().raise({
        key: requiredString(args.key, 'key'),
        kind: requiredString(args.kind, 'kind'),
        title: requiredString(args.title, 'title'),
        body: optionalString(args.body, 'body'),
        severity: isNoticeSeverity(args.severity) ? args.severity : undefined,
        responsible: optionalString(args.responsible, 'responsible'),
        subscribers: subscribersOf(args),
      });
      return {
        created,
        notice: {
          id: notice.id, key: notice.key, kind: notice.kind, severity: notice.severity,
          title: notice.title, createdAt: notice.createdAt, expiresAt: notice.expiresAt,
          recipients: notice.recipients,
        },
      };
    },
  },
  {
    name: 'whatsapp_mark_notice_read',
    description: 'Mark one operator notice read for one person (default owner), or every active notice with all=true. Read state is per person; other recipients stay unread.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        personId: { type: 'string', description: 'Person marking read (default owner)' },
        id: { type: 'string', description: 'Notice ID from whatsapp_list_notices' },
        all: { type: 'boolean', description: 'Mark every active notice read for this person' },
      },
    },
    handler: async (args, ctx) => {
      const store = ctx.memoryStore.getNoticeStore();
      const personId = personIdOf(args);
      if (optionalBoolean(args.all, 'all')) {
        const marked = store.markAllRead(personId);
        return { personId, marked, unreadCount: store.unreadCount(personId) };
      }
      const id = requiredString(args.id, 'id');
      if (!store.markRead(personId, id)) {
        throw new Error('Notice not found for this person');
      }
      return { personId, marked: 1, unreadCount: store.unreadCount(personId) };
    },
  },
];
