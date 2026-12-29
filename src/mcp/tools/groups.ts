import {
  GroupAdminError,
  type GroupAdminService,
  type GroupJoinPolicyPatch,
} from '../../agent/group-admin-service';
import {
  GROUP_JOIN_REQUEST_ACTIONS,
  GROUP_PARTICIPANT_ACTIONS,
  type GroupJoinRequestAction,
  type GroupParticipantAction,
} from '../../transport/group-admin';
import {
  canonicalizeChatId,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requireService,
  requiredString,
  type McpToolDefinition,
} from '../tool-registry';

// #501 slice 1: group metadata + invite lifecycle. Metadata and invite reads
// are read-only; revoke and send mutate the group's invite state and stay
// behind the service's admin guard. The invite code is a bearer credential:
// it is returned only to these owner-controlled tool calls, never logged.
function groupAdmin(ctx: { groupAdmin?: GroupAdminService }): GroupAdminService {
  return requireService(ctx.groupAdmin, 'Group admin (Baileys group operations)');
}

function groupIdArg(args: Record<string, unknown>): string {
  const groupId = requiredString(args.groupId, 'groupId').trim();
  if (groupId.length === 0 || groupId.length > 64) {
    throw new Error('groupId must be a WhatsApp group id ending in @g.us');
  }
  return groupId;
}

// #501 slice 2: participant/settings tools. Destructive calls (leave,
// removing an admin, bulk removal) are two-step: the first call returns a
// confirmation token bound to the exact payload; the call that carries it
// executes. Tokens expire in 10 minutes and work once.
function participantsArg(args: Record<string, unknown>): string[] {
  const raw = args.participants;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50) {
    throw new Error('participants must be an array of 1-50 JIDs');
  }
  return raw.map((entry, index) => {
    if (typeof entry !== 'string' || entry.trim().length === 0 || entry.length > 64) {
      throw new Error(`participants[${index}] must be a JID string`);
    }
    return entry.trim();
  });
}

function actionArg(args: Record<string, unknown>): GroupParticipantAction {
  const action = requiredString(args.action, 'action');
  const found = GROUP_PARTICIPANT_ACTIONS.find((candidate) => candidate === action);
  if (!found) throw new Error('action must be add, remove, promote, or demote');
  return found;
}

function joinRequestActionArg(args: Record<string, unknown>): GroupJoinRequestAction {
  const action = requiredString(args.action, 'action');
  const found = GROUP_JOIN_REQUEST_ACTIONS.find((candidate) => candidate === action);
  if (!found) throw new Error('action must be approve or reject');
  return found;
}

// #501 slice 4: policy list args accept JIDs or bare phone numbers (like
// participants); the service re-validates the merged policy fail-closed.
function policyListArg(args: Record<string, unknown>, field: 'allowlist' | 'denylist'): string[] | undefined {
  const raw = args[field];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 200) {
    throw new Error(`${field} must be an array of at most 200 JIDs`);
  }
  return raw.map((entry, index) => {
    if (typeof entry !== 'string' || entry.trim().length === 0 || entry.length > 64) {
      throw new Error(`${field}[${index}] must be a JID string`);
    }
    return entry.trim();
  });
}

function policyMethodsArg(args: Record<string, unknown>): string[] | undefined {
  const raw = args.approveMethods;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error('approveMethods must be an array of request methods');
  return raw.map((entry, index) => {
    if (typeof entry !== 'string') throw new Error(`approveMethods[${index}] must be a string`);
    return entry;
  });
}

function confirmationArg(args: Record<string, unknown>): string | undefined {
  const token = optionalString(args.confirmationToken, 'confirmationToken');
  if (token !== undefined && (token.length === 0 || token.length > 128)) {
    throw new Error('confirmationToken must be 1-128 characters');
  }
  return token;
}

async function canonicalParticipants(
  ctx: Parameters<NonNullable<McpToolDefinition['handler']>>[1],
  participants: string[],
): Promise<string[]> {
  const canonical: string[] = [];
  for (const participant of participants) {
    // Full JIDs are already canonical; bare phone numbers resolve through the transport.
    const isFullJid = participant.endsWith('@s.whatsapp.net') || participant.endsWith('@lid');
    canonical.push(isFullJid ? participant : await canonicalizeChatId(ctx, participant));
  }
  return canonical;
}

function publicRecord(record: { inviteCode?: string }): Record<string, unknown> {
  const { inviteCode: _inviteCode, ...rest } = record;
  return rest;
}

export const groupTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_group_metadata',
    description: 'Read a WhatsApp group\'s metadata: subject, description, settings (announce/restrict/member-add/join-approval), ephemeral duration, participant count and roster with roles, and this number\'s own role. Serves the stored snapshot and refreshes it when stale; pass refresh=true to force a live fetch. Drift against the stored snapshot is reported as changedFields.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        refresh: { type: 'boolean', description: 'Force a live metadata fetch instead of the stored snapshot' },
      },
      required: ['groupId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const refresh = optionalBoolean(args.refresh, 'refresh') ?? false;
      const { record, refreshed, changedFields } = await service.getMetadata(groupIdArg(args), { refresh });
      const { inviteCode: _inviteCode, ...group } = record;
      return { group, refreshed, changedFields };
    },
  },
  {
    name: 'whatsapp_group_invite_get',
    description: 'Get the current invite link for a WhatsApp group this number participates in. Returns the invite code, the https://chat.whatsapp.com link, and the invite generation. Treat the link as a credential: anyone holding it can ask to join.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
      },
      required: ['groupId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      return service.getInvite(groupIdArg(args), 'mcp');
    },
  },
  {
    name: 'whatsapp_group_invite_revoke',
    description: 'Revoke a WhatsApp group\'s invite link and rotate its code; the previous link stops admitting anyone immediately. Requires this number to be a group admin. Returns the new code, link, and generation.',
    annotations: { destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
      },
      required: ['groupId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      return service.revokeInvite(groupIdArg(args), 'mcp');
    },
  },
  {
    name: 'whatsapp_group_invite_send',
    description: 'Send a WhatsApp group\'s invite link to one direct chat through the send ledger (pacing and dedupe apply; resending the same generation to the same chat is a no-op). Requires this number to be a group admin and refuses opted-out recipients. Optionally prepend a custom message (max 1000 characters) and pick the default copy locale.',
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        chatId: { type: 'string', description: 'Direct chat id to receive the invite link' },
        message: { type: 'string', description: 'Optional custom text placed before the link' },
        locale: { type: 'string', enum: ['ar', 'en'], description: 'Locale for the default invite text' },
      },
      required: ['groupId', 'chatId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const chatIdRaw = requiredString(args.chatId, 'chatId').trim();
      if (chatIdRaw.length === 0 || chatIdRaw.length > 128) {
        throw new Error('chatId must be 1-128 characters');
      }
      const chatId = await canonicalizeChatId(ctx, chatIdRaw);
      const message = optionalString(args.message, 'message');
      const localeRaw = optionalString(args.locale, 'locale');
      if (localeRaw !== undefined && localeRaw !== 'ar' && localeRaw !== 'en') {
        throw new Error('locale must be ar or en');
      }
      try {
        return await service.sendInvite(groupIdArg(args), chatId, {
          source: 'mcp',
          ...(message !== undefined ? { message } : {}),
          ...(localeRaw !== undefined ? { locale: localeRaw } : {}),
        });
      } catch (error) {
        if (error instanceof GroupAdminError) throw new Error(`${error.code}: ${error.message}`, { cause: error });
        throw error;
      }
    },
  },
  {
    name: 'whatsapp_group_create',
    description: 'Create a WhatsApp group with this number as owner. Participants are direct JIDs (or phone numbers); opted-out contacts and this number itself are excluded and reported in refused. Returns the stored group record (invite code omitted), who was added, and who was refused with reasons.',
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'Group subject, 1-100 characters' },
        participants: { type: 'array', items: { type: 'string' }, description: '1-50 direct JIDs or phone numbers' },
      },
      required: ['subject', 'participants'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const participants = await canonicalParticipants(ctx, participantsArg(args));
      const result = await service.createGroup(
        { subject: requiredString(args.subject, 'subject'), participants },
        'mcp',
      );
      return { group: publicRecord(result.group), added: result.added, refused: result.refused };
    },
  },
  {
    name: 'whatsapp_group_participants_update',
    description: 'Add, remove, promote, or demote group participants. Requires this number to be a group admin (adds follow the group member-add mode). Every target gets its own outcome: ok, failed with the transport status, or refused with a reason (opted out, already participant, self-protection). Removing an admin or more than 5 participants is destructive: the first call returns confirmationRequired with a single-use confirmationToken; repeat the identical call with that token to execute.',
    annotations: { destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        action: { type: 'string', enum: ['add', 'remove', 'promote', 'demote'] },
        participants: { type: 'array', items: { type: 'string' }, description: '1-50 direct JIDs or phone numbers' },
        confirmationToken: { type: 'string', description: 'Token from a previous confirmationRequired response for this exact call' },
      },
      required: ['groupId', 'action', 'participants'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const participants = await canonicalParticipants(ctx, participantsArg(args));
      const token = confirmationArg(args);
      const result = await service.updateParticipants(groupIdArg(args), actionArg(args), participants, {
        source: 'mcp',
        ...(token !== undefined ? { confirmationToken: token } : {}),
      });
      if ('confirmationRequired' in result) return result;
      return { results: result.results, group: publicRecord(result.record), refreshed: result.refreshed };
    },
  },
  {
    name: 'whatsapp_group_update_subject',
    description: 'Rename a WhatsApp group (subject 1-100 characters). Follows the group restrict setting: members may rename when settings are unrestricted, otherwise admins only.',
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        subject: { type: 'string', description: 'New subject, 1-100 characters' },
      },
      required: ['groupId', 'subject'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const result = await service.updateSubject(groupIdArg(args), requiredString(args.subject, 'subject'), 'mcp');
      return { group: publicRecord(result.record), refreshed: result.refreshed, changedFields: result.changedFields };
    },
  },
  {
    name: 'whatsapp_group_update_description',
    description: 'Set or clear a WhatsApp group description (max 512 characters; empty string or null clears). Follows the group restrict setting like subject edits.',
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        description: { type: ['string', 'null'], description: 'New description, or null/empty to clear' },
      },
      required: ['groupId', 'description'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const raw = args.description;
      if (raw !== null && typeof raw !== 'string') throw new Error('description must be a string or null');
      const result = await service.updateDescription(groupIdArg(args), raw, 'mcp');
      return { group: publicRecord(result.record), refreshed: result.refreshed, changedFields: result.changedFields };
    },
  },
  {
    name: 'whatsapp_group_update_picture',
    description: 'Replace a WhatsApp group picture from base64-encoded JPEG, PNG, or WebP bytes (max 512 KiB, verified by magic bytes). Follows the group restrict setting like subject edits.',
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        imageBase64: { type: 'string', description: 'Base64 image bytes (JPEG, PNG, or WebP, max 512 KiB)' },
      },
      required: ['groupId', 'imageBase64'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const result = await service.updatePicture(groupIdArg(args), requiredString(args.imageBase64, 'imageBase64'), 'mcp');
      return { group: publicRecord(result.record), refreshed: result.refreshed, changedFields: result.changedFields };
    },
  },
  {
    name: 'whatsapp_group_update_settings',
    description: 'Change WhatsApp group settings: announce (only admins post), restrict (only admins edit settings), memberAddMode (all members may add), joinApprovalMode, and ephemeralDuration (0, 86400, 604800, or 7776000 seconds). Admin-only; only fields that actually change are applied, and a patch that changes nothing is refused.',
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        announce: { type: 'boolean' },
        restrict: { type: 'boolean' },
        memberAddMode: { type: 'boolean' },
        joinApprovalMode: { type: 'boolean' },
        ephemeralDuration: { type: 'number', enum: [0, 86400, 604800, 7776000] },
      },
      required: ['groupId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const result = await service.updateSettings(groupIdArg(args), {
        ...(optionalBoolean(args.announce, 'announce') !== undefined ? { announce: optionalBoolean(args.announce, 'announce') } : {}),
        ...(optionalBoolean(args.restrict, 'restrict') !== undefined ? { restrict: optionalBoolean(args.restrict, 'restrict') } : {}),
        ...(optionalBoolean(args.memberAddMode, 'memberAddMode') !== undefined ? { memberAddMode: optionalBoolean(args.memberAddMode, 'memberAddMode') } : {}),
        ...(optionalBoolean(args.joinApprovalMode, 'joinApprovalMode') !== undefined ? { joinApprovalMode: optionalBoolean(args.joinApprovalMode, 'joinApprovalMode') } : {}),
        ...(optionalNumber(args.ephemeralDuration, 'ephemeralDuration') !== undefined ? { ephemeralDuration: optionalNumber(args.ephemeralDuration, 'ephemeralDuration') } : {}),
      }, 'mcp');
      return { group: publicRecord(result.record), refreshed: result.refreshed, changedFields: result.changedFields };
    },
  },
  {
    name: 'whatsapp_group_leave',
    description: 'Leave a WhatsApp group. Destructive and two-step: the first call returns confirmationRequired with a single-use confirmationToken; repeat with that token to actually leave. The stored record stops claiming participation afterwards.',
    annotations: { destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        confirmationToken: { type: 'string', description: 'Token from a previous confirmationRequired response for this group' },
      },
      required: ['groupId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const token = confirmationArg(args);
      const result = await service.leaveGroup(groupIdArg(args), {
        source: 'mcp',
        ...(token !== undefined ? { confirmationToken: token } : {}),
      });
      if ('confirmationRequired' in result) return result;
      return { left: true, group: publicRecord(result.record) };
    },
  },
  {
    name: 'whatsapp_group_audit',
    description: 'Read the group-admin audit trail for one group: every create/participant/settings/leave attempt with its outcome and targets, newest first.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        limit: { type: 'number', description: 'Max entries, 1-200 (default 50)' },
      },
      required: ['groupId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      return { audit: service.listAudit(groupIdArg(args), optionalNumber(args.limit, 'limit') ?? 50) };
    },
  },
  {
    name: 'whatsapp_group_join_requests',
    description: 'List pending join requests for a WhatsApp group whose join-approval mode is on: requester JID, request method (invite_link/linked_group_join/non_admin_add when known), requested time, and queue generation, oldest first. Requires this number to be a group admin. Serves the durable queue; pass refresh=true to poll WhatsApp first (the poll is authoritative — requests decided elsewhere resolve out of the queue). Pass includeResolved=true to also see recently approved/rejected/revoked requests.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        refresh: { type: 'boolean', description: 'Poll WhatsApp for the current pending list before answering' },
        includeResolved: { type: 'boolean', description: 'Also return recently decided/withdrawn requests' },
      },
      required: ['groupId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const result = await service.listJoinRequests(groupIdArg(args), {
        refresh: optionalBoolean(args.refresh, 'refresh') ?? false,
        includeResolved: optionalBoolean(args.includeResolved, 'includeResolved') ?? false,
      });
      return {
        requests: result.requests, pendingCount: result.pendingCount,
        refreshed: result.refreshed, newCount: result.newCount, resolvedCount: result.resolvedCount,
      };
    },
  },
  {
    name: 'whatsapp_group_join_request_decide',
    description: 'Approve or reject pending join requests for a WhatsApp group. Requires this number to be a group admin. Per-request outcomes are honest: ok, failed with the transport status (the request stays pending), or refused with a reason (not pending, already a participant, opted out — approvals only; rejecting sends nothing and stays allowed — self, or a decision already in flight). Every attempt is audited.',
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        action: { type: 'string', enum: ['approve', 'reject'] },
        participants: { type: 'array', items: { type: 'string' }, description: '1-50 requester JIDs from whatsapp_group_join_requests' },
      },
      required: ['groupId', 'action', 'participants'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const participants = await canonicalParticipants(ctx, participantsArg(args));
      const result = await service.decideJoinRequests(
        groupIdArg(args), joinRequestActionArg(args), participants, { source: 'mcp' },
      );
      return { results: result.results, requests: result.requests, pendingCount: result.pendingCount };
    },
  },
  {
    name: 'whatsapp_group_join_policy_get',
    description: 'Read a WhatsApp group\'s join-request auto-policy: enabled flag, auto-approve mode (none/allowlist/all), denylist rejection, allowlist and denylist JIDs, approved request methods, hourly auto-decision cap, approval delay, and the policy revision. Policies are OFF by default; a group with no saved policy reads as disabled. Requires this number to be a group admin.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
      },
      required: ['groupId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      return { policy: await service.getJoinPolicy(groupIdArg(args)) };
    },
  },
  {
    name: 'whatsapp_group_join_policy_update',
    description: 'Save a WhatsApp group\'s join-request auto-policy (admin-only). Auto decisions run on queue ingestion (poll and join-request events) and immediately on save: denylisted requesters auto-reject first, opted-out requesters are never auto-approved, and every auto decision rides the same generation-fenced claim as a manual decision. Fields left out keep their saved values; a patch that changes nothing, lists a JID on both lists, or exceeds bounds (200 list entries, 1-120 auto decisions/hour, delay up to 24h) is refused. Returns the saved policy with its new revision plus how many pending requests it decided on save.',
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        enabled: { type: 'boolean', description: 'Master switch; policies are off until enabled' },
        autoApprove: { type: 'string', enum: ['none', 'allowlist', 'all'], description: 'Auto-approve nobody, allowlisted requesters, or every requester that passes the guards' },
        autoRejectDenylist: { type: 'boolean', description: 'Auto-reject denylisted requesters (checked before any approval)' },
        allowlist: { type: 'array', items: { type: 'string' }, description: 'Up to 200 JIDs or phone numbers eligible for auto-approve' },
        denylist: { type: 'array', items: { type: 'string' }, description: 'Up to 200 JIDs or phone numbers to auto-reject' },
        approveMethods: { type: 'array', items: { type: 'string', enum: ['invite_link', 'linked_group_join', 'non_admin_add'] }, description: 'Request methods eligible for auto-approve' },
        maxAutoDecisionsPerHour: { type: 'number', description: 'Hourly auto-decision budget, 1-120 (default 20)' },
        autoApproveDelayMs: { type: 'number', description: 'Minimum request age before auto-approve, 0 to 86400000 ms' },
      },
      required: ['groupId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const patch: GroupJoinPolicyPatch = {};
      const enabled = optionalBoolean(args.enabled, 'enabled');
      if (enabled !== undefined) patch.enabled = enabled;
      const autoApprove = optionalString(args.autoApprove, 'autoApprove');
      if (autoApprove !== undefined) {
        if (autoApprove !== 'none' && autoApprove !== 'allowlist' && autoApprove !== 'all') {
          throw new Error('autoApprove must be none, allowlist, or all');
        }
        patch.autoApprove = autoApprove;
      }
      const autoRejectDenylist = optionalBoolean(args.autoRejectDenylist, 'autoRejectDenylist');
      if (autoRejectDenylist !== undefined) patch.autoRejectDenylist = autoRejectDenylist;
      const allowlist = policyListArg(args, 'allowlist');
      if (allowlist !== undefined) patch.allowlist = await canonicalParticipants(ctx, allowlist);
      const denylist = policyListArg(args, 'denylist');
      if (denylist !== undefined) patch.denylist = await canonicalParticipants(ctx, denylist);
      const approveMethods = policyMethodsArg(args);
      if (approveMethods !== undefined) patch.approveMethods = approveMethods;
      const maxPerHour = optionalNumber(args.maxAutoDecisionsPerHour, 'maxAutoDecisionsPerHour');
      if (maxPerHour !== undefined) patch.maxAutoDecisionsPerHour = maxPerHour;
      const delay = optionalNumber(args.autoApproveDelayMs, 'autoApproveDelayMs');
      if (delay !== undefined) patch.autoApproveDelayMs = delay;
      try {
        return await service.updateJoinPolicy(groupIdArg(args), patch, 'mcp');
      } catch (error) {
        if (error instanceof GroupAdminError) throw new Error(`${error.code}: ${error.message}`, { cause: error });
        throw error;
      }
    },
  },
  {
    name: 'whatsapp_group_anti_forward_flags',
    description: 'List group anti-forward owner-review flags (#961): forwarded-newsletter posts flagged in opted-in groups, metadata only (provenance, mode, sales-signal classes; never message text). Flag-only v1: nothing was deleted, muted, or sent. Configure the guard via whatsapp_update_persona_settings groupAntiForward {enabled, groups:[{groupId, mode: flag|sales-guard, exemptSenders, exemptChannels}]}; it is off by default.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'resolved'], description: 'Filter by flag status (default: all)' },
        groupId: { type: 'string', description: 'Filter to one group id ending in @g.us' },
        limit: { type: 'number', description: 'Max flags to return, 1-200 (default 50)' },
      },
    },
    handler: async (args, ctx) => {
      const status = optionalString(args.status, 'status');
      if (status !== undefined && status !== 'open' && status !== 'resolved') {
        throw new Error('status must be open or resolved');
      }
      const groupId = optionalString(args.groupId, 'groupId');
      const store = ctx.memoryStore.getGroupAntiForwardStore();
      return {
        flags: store.listFlags({
          ...(status ? { status } : {}),
          ...(groupId ? { chatId: groupId } : {}),
          ...(optionalNumber(args.limit, 'limit') !== undefined
            ? { limit: optionalNumber(args.limit, 'limit') } : {}),
        }),
        openCount: store.countOpen(),
      };
    },
  },
  {
    name: 'whatsapp_group_anti_forward_flag_resolve',
    description: 'Resolve one group anti-forward flag (#961) after owner review: dismissed, exempted_sender, or exempted_channel. Resolving records the verdict only; adding the actual exemption is a groupAntiForward settings patch. Idempotent: a second resolve returns the first verdict.',
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        flagId: { type: 'string', description: 'Flag id from whatsapp_group_anti_forward_flags' },
        resolution: { type: 'string', enum: ['dismissed', 'exempted_sender', 'exempted_channel'], description: 'How the owner settled this flag' },
      },
      required: ['flagId', 'resolution'],
    },
    handler: async (args, ctx) => {
      const flagId = requiredString(args.flagId, 'flagId');
      const resolution = requiredString(args.resolution, 'resolution');
      if (resolution !== 'dismissed' && resolution !== 'exempted_sender' && resolution !== 'exempted_channel') {
        throw new Error('resolution must be dismissed, exempted_sender, or exempted_channel');
      }
      const flag = ctx.memoryStore.getGroupAntiForwardStore()
        .resolveFlag(flagId, { resolution, resolvedBy: 'mcp' });
      if (!flag) throw new Error('Flag not found');
      return { flag };
    },
  },
];
