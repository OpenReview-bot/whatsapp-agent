import { CALL_STATUSES, type CallStatus } from '../../domain/call-log-store';
import {
  type McpToolDefinition,
  optionalString,
} from '../tool-registry';

// #500: read access to the inbound call log. Calls are transport facts, so
// this surface is read-only: rejecting and fallback text stay owner settings.
export const callsTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_list_calls',
    description: 'List inbound WhatsApp calls from the call log (newest first) with status lifecycle (offered, accepted, rejected, timeout, terminated), video/group flags, auto-reject outcome, and fallback-text outcome. Filter by chatId and/or status; page with limit (1-200, default 50) and offset.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'Only calls for this chat id' },
        status: { type: 'string', enum: [...CALL_STATUSES], description: 'Only calls in this lifecycle status' },
        limit: { type: 'number', description: 'Page size, 1-200 (default 50)' },
        offset: { type: 'number', description: 'Page offset (default 0)' },
      },
    },
    handler: async (args, ctx) => {
      const chatId = optionalString(args.chatId, 'chatId');
      if (chatId !== undefined && (chatId.length === 0 || chatId.length > 128)) {
        throw new Error('chatId must be 1-128 characters');
      }
      const statusRaw = optionalString(args.status, 'status');
      const status: CallStatus | undefined = statusRaw === undefined
        ? undefined
        : CALL_STATUSES.find((candidate) => candidate === statusRaw);
      if (statusRaw !== undefined && !status) {
        throw new Error(`status must be one of ${CALL_STATUSES.join(', ')}`);
      }
      const limit = args.limit === undefined ? 50 : args.limit;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new Error('limit must be an integer between 1 and 200');
      }
      const offset = args.offset === undefined ? 0 : args.offset;
      if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
        throw new Error('offset must be a non-negative integer');
      }
      const { calls, total } = ctx.memoryStore.getCallLogStore().list({
        ...(chatId ? { chatId } : {}),
        ...(status ? { status } : {}),
        limit,
        offset,
      });
      return { calls, total, limit, offset };
    },
  },
];
