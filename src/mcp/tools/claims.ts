/**
 * #320 backfill tools: pair historical claim-gate traces (held on drafts) to the
 * sent replies of their turns where the pairing is provable. Dry-run by default;
 * applying requires `confirm: true`. Ambiguous pairs are refused and counted.
 */

import { claimBackfillStatus, runClaimGateBackfill } from '../../domain/claim-gate-backfill';
import {
  type McpToolDefinition,
  optionalBoolean,
  optionalNumber,
  optionalString,
} from '../tool-registry';

export const claimTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_claim_backfill_status',
    description: 'Historical claim-gate backfill audit: the run ledger plus a live pending scan (paired / ambiguous / unpaired / already-present counts). Writes nothing.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => claimBackfillStatus(ctx.memoryStore),
  },
  {
    name: 'whatsapp_backfill_claim_traces',
    description: 'Run one bounded batch of the historical claim-gate backfill: joins draft-held gate verdicts to sent replies only where pairing is provable (exact replyToId, exact sent-text match, or single-pending order); ambiguous pairs are refused and counted. Dry-run by default; set dryRun false with confirm true to write. Resume with the returned nextCursor.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'Default true; false applies the pairings' },
        confirm: { type: 'boolean', description: 'Required true when dryRun is false' },
        batchSize: { type: 'number', description: 'Chats per batch (1-500, default 50)' },
        cursor: { type: 'string', description: 'Resume after this chat id (the previous nextCursor)' },
      },
    },
    handler: async (args, ctx) => {
      const dryRun = optionalBoolean(args.dryRun, 'dryRun') ?? true;
      if (!dryRun && optionalBoolean(args.confirm, 'confirm') !== true) {
        throw new Error('confirm: true is required to apply the backfill');
      }
      return runClaimGateBackfill(ctx.memoryStore, {
        dryRun,
        batchSize: optionalNumber(args.batchSize, 'batchSize'),
        cursor: optionalString(args.cursor, 'cursor'),
        actor: 'mcp',
      });
    },
  },
];
