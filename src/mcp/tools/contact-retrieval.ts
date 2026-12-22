import {
  contactRetrievalDepsFromMemoryStore,
  createContactRetrieval,
  type ContactRetrieval,
} from '../../crm/contact-retrieval';
import {
  type McpToolContext,
  type McpToolDefinition,
  optionalNumber,
  optionalString,
  requiredString,
} from '../tool-registry';

/** #582: one retrieval instance per call; identity evidence is read live. */
export function contactRetrievalFor(ctx: McpToolContext): ContactRetrieval {
  return createContactRetrieval(contactRetrievalDepsFromMemoryStore(ctx.memoryStore, {
    directory: ctx.contactDirectory,
    brandId: ctx.brandId,
    canonicalizeJid: ctx.whatsappClient.canonicalizeJid
      ? (jid) => ctx.whatsappClient.canonicalizeJid?.(jid) ?? jid
      : undefined,
  }));
}

export const contactRetrievalTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_resolve_contact',
    description: 'Resolve a partial name, phone (any format incl. Arabic-Indic digits), JID, or LID to ranked contact candidates {chatId, name, phone, stage, matchReason, confidence}. Ambiguous matches return every candidate for disambiguation; unknown queries return a typed empty reason. Owner surface only; never exposed in customer turns.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Partial name, phone number, WhatsApp JID, or LID' },
        limit: { type: 'number', description: 'Max candidates to return (default 10, max 25)' },
      },
      required: ['query'],
    },
    handler: async (args, ctx) => {
      const query = requiredString(args.query, 'query');
      const limit = optionalNumber(args.limit, 'limit');
      return contactRetrievalFor(ctx).resolveContact(query, { limit });
    },
  },
  {
    name: 'whatsapp_get_contact_chats',
    description: 'List every chat involving a contact: their direct chat plus group chats where they sent stored messages, each with last-message summary, unread count, and conversation lifecycle state. Stable keyset pagination via cursor. Ambiguous contact references are refused with candidates instead of guessed.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        contact: { type: 'string', description: 'Contact chatId/JID, phone, or unambiguous name' },
        limit: { type: 'number', description: 'Max chats per page (default 20, max 100)' },
        cursor: { type: 'string', description: 'nextCursor from the previous page' },
      },
      required: ['contact'],
    },
    handler: async (args, ctx) => {
      const contact = requiredString(args.contact, 'contact');
      const limit = optionalNumber(args.limit, 'limit');
      const cursor = optionalString(args.cursor, 'cursor');
      return contactRetrievalFor(ctx).getContactChats(contact, { limit, cursor });
    },
  },
  {
    name: 'whatsapp_get_last_interaction',
    description: 'Most recent message involving a contact across all chats, either direction, with chat context, direction, provenance, and a contextRef {chatId, messageId} linkable to the anchored message-context tool. Returns interaction: null with reason no_interaction when the contact has no stored messages.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        contact: { type: 'string', description: 'Contact chatId/JID, phone, or unambiguous name' },
      },
      required: ['contact'],
    },
    handler: async (args, ctx) => {
      const contact = requiredString(args.contact, 'contact');
      return contactRetrievalFor(ctx).getLastInteraction(contact);
    },
  },
];
