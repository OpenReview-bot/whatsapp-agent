/**
 * #501 group administration routes, moved out of api.ts (#270) with no
 * behavior change: metadata, invites, participants, settings, audit and
 * join requests. The invite code is a bearer credential: metadata and list
 * responses omit it; only the invite endpoints return it, to the
 * authenticated owner surface.
 */
import type { Context, Hono } from 'hono';
import { GroupAdminError, type GroupAdminService } from '../agent/group-admin-service';
import type { MemoryStore } from '../domain/memory-store';
import type { GroupRecord } from '../domain/group-store';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import { readFunnelJson } from './capped-json-body';

function publicGroup(record: GroupRecord) {
  const { inviteCode: _inviteCode, ...group } = record;
  return group;
}

function groupError(c: Context, error: unknown) {
  if (error instanceof GroupAdminError) {
    const status = error.code.startsWith('invalid_') ? 400
      : error.code === 'not_admin' || error.code === 'not_participant' ? 403
      : error.code === 'recipient_opted_out' || error.code === 'confirmation_invalid' ? 409
      : error.code === 'rate_limited' ? 429
      : 502;
    return c.json({ error: error.message, code: error.code }, status);
  }
  logEvent('warn', 'group_admin_route_failed', { error: describeErrorDetail(error) });
  return c.json({ error: 'Group operation failed' }, 500);
}

function groupAdminUnavailable(c: Context) {
  return c.json({ error: 'Group administration is not available on this transport (Baileys group operations required)' }, 501);
}

export interface GroupRouteDeps {
  memoryStore: MemoryStore;
  groupAdmin?: GroupAdminService;
  whatsappClient?: WhatsAppSocketClient;
}

export function registerGroupRoutes(app: Hono, deps: GroupRouteDeps): void {
  // #501 slice 1: group metadata + invite lifecycle (helpers at module scope).

  app.get('/api/groups', (c) => {
    const limitParam = c.req.query('limit');
    const limit = limitParam === undefined ? 50 : Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: 'limit must be an integer between 1 and 200' }, 400);
    }
    const offsetParam = c.req.query('offset');
    const offset = offsetParam === undefined ? 0 : Number(offsetParam);
    if (!Number.isInteger(offset) || offset < 0) {
      return c.json({ error: 'offset must be a non-negative integer' }, 400);
    }
    const { groups, total } = deps.memoryStore.getGroupStore().list({ limit, offset });
    c.header('Cache-Control', 'no-store');
    return c.json({ groups: groups.map(publicGroup), total, limit, offset });
  });

  app.get('/api/groups/:groupId/metadata', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    try {
      const { record, refreshed, changedFields } = await groupAdmin.getMetadata(
        c.req.param('groupId'),
        { refresh: c.req.query('refresh') === '1' },
      );
      c.header('Cache-Control', 'no-store');
      return c.json({ group: publicGroup(record), refreshed, changedFields });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.get('/api/groups/:groupId/invite', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    try {
      const invite = await groupAdmin.getInvite(c.req.param('groupId'), 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json(invite);
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.post('/api/groups/:groupId/invite/revoke', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    try {
      const invite = await groupAdmin.revokeInvite(c.req.param('groupId'), 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json(invite);
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.post('/api/groups/:groupId/invite/send', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 16_384);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body || typeof body.chatId !== 'string') {
      return c.json({ error: 'chatId is required' }, 400);
    }
    const message = typeof body.message === 'string' ? body.message : undefined;
    const locale = body.locale === 'ar' || body.locale === 'en' ? body.locale : undefined;
    if (body.locale !== undefined && locale === undefined) {
      return c.json({ error: 'locale must be ar or en' }, 400);
    }
    try {
      let chatId = body.chatId;
      if (deps.whatsappClient?.canonicalizeJid) {
        chatId = await deps.whatsappClient.canonicalizeJid(chatId);
      }
      const result = await groupAdmin.sendInvite(c.req.param('groupId'), chatId, {
        source: 'ui',
        ...(message !== undefined ? { message } : {}),
        ...(locale !== undefined ? { locale } : {}),
      });
      c.header('Cache-Control', 'no-store');
      return c.json(result);
    } catch (error) {
      return groupError(c, error);
    }
  });

  // #501 slice 2: creation, participants, settings, leave, audit. Destructive
  // calls answer 202 with a single-use confirmation token; repeating the
  // identical call with the token executes.

  app.post('/api/groups', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 16_384);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body || typeof body.subject !== 'string' || !Array.isArray(body.participants)) {
      return c.json({ error: 'subject and participants are required' }, 400);
    }
    try {
      const participants: string[] = [];
      for (const entry of body.participants) {
        if (typeof entry !== 'string') return c.json({ error: 'participants must be JID strings' }, 400);
        participants.push(deps.whatsappClient?.canonicalizeJid && !entry.endsWith('@lid')
          ? await deps.whatsappClient.canonicalizeJid(entry)
          : entry);
      }
      const result = await groupAdmin.createGroup({ subject: body.subject, participants }, 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json({ group: publicGroup(result.group), added: result.added, refused: result.refused });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.post('/api/groups/:groupId/participants', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 16_384);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body) return c.json({ error: 'action and participants are required' }, 400);
    const action = body.action;
    if (action !== 'add' && action !== 'remove' && action !== 'promote' && action !== 'demote') {
      return c.json({ error: 'action must be add, remove, promote, or demote' }, 400);
    }
    if (!Array.isArray(body.participants)) {
      return c.json({ error: 'participants must be an array of JIDs' }, 400);
    }
    try {
      const participants: string[] = [];
      for (const entry of body.participants) {
        if (typeof entry !== 'string') return c.json({ error: 'participants must be JID strings' }, 400);
        participants.push(deps.whatsappClient?.canonicalizeJid && !entry.endsWith('@lid')
          ? await deps.whatsappClient.canonicalizeJid(entry)
          : entry);
      }
      const result = await groupAdmin.updateParticipants(c.req.param('groupId'), action, participants, {
        source: 'ui',
        ...(typeof body.confirmationToken === 'string' ? { confirmationToken: body.confirmationToken } : {}),
      });
      c.header('Cache-Control', 'no-store');
      if ('confirmationRequired' in result) return c.json(result, 202);
      return c.json({ results: result.results, group: publicGroup(result.record), refreshed: result.refreshed });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.put('/api/groups/:groupId/subject', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 4096);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body || typeof body.subject !== 'string') return c.json({ error: 'subject is required' }, 400);
    try {
      const result = await groupAdmin.updateSubject(c.req.param('groupId'), body.subject, 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json({ group: publicGroup(result.record), refreshed: result.refreshed, changedFields: result.changedFields });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.put('/api/groups/:groupId/description', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 4096);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body || (body.description !== null && typeof body.description !== 'string')) {
      return c.json({ error: 'description must be a string or null' }, 400);
    }
    try {
      const result = await groupAdmin.updateDescription(c.req.param('groupId'), body.description, 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json({ group: publicGroup(result.record), refreshed: result.refreshed, changedFields: result.changedFields });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.put('/api/groups/:groupId/picture', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 1_048_576);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body || typeof body.imageBase64 !== 'string') return c.json({ error: 'imageBase64 is required' }, 400);
    try {
      const result = await groupAdmin.updatePicture(c.req.param('groupId'), body.imageBase64, 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json({ group: publicGroup(result.record), refreshed: result.refreshed, changedFields: result.changedFields });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.put('/api/groups/:groupId/settings', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 4096);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body) return c.json({ error: 'settings patch is required' }, 400);
    const patch: {
      announce?: boolean; restrict?: boolean; memberAddMode?: boolean;
      joinApprovalMode?: boolean; ephemeralDuration?: number;
    } = {};
    for (const field of ['announce', 'restrict', 'memberAddMode', 'joinApprovalMode'] as const) {
      if (body[field] !== undefined) {
        if (typeof body[field] !== 'boolean') return c.json({ error: `${field} must be a boolean` }, 400);
        patch[field] = body[field];
      }
    }
    if (body.ephemeralDuration !== undefined) {
      if (typeof body.ephemeralDuration !== 'number') return c.json({ error: 'ephemeralDuration must be a number' }, 400);
      patch.ephemeralDuration = body.ephemeralDuration;
    }
    try {
      const result = await groupAdmin.updateSettings(c.req.param('groupId'), patch, 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json({ group: publicGroup(result.record), refreshed: result.refreshed, changedFields: result.changedFields });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.post('/api/groups/:groupId/leave', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 4096);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    try {
      const result = await groupAdmin.leaveGroup(c.req.param('groupId'), {
        source: 'ui',
        ...(typeof body?.confirmationToken === 'string' ? { confirmationToken: body.confirmationToken } : {}),
      });
      c.header('Cache-Control', 'no-store');
      if ('confirmationRequired' in result) return c.json(result, 202);
      return c.json({ left: true, group: publicGroup(result.record) });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.get('/api/groups/:groupId/audit', (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const limitParam = c.req.query('limit');
    const limit = limitParam === undefined ? 50 : Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: 'limit must be an integer between 1 and 200' }, 400);
    }
    try {
      const audit = groupAdmin.listAudit(c.req.param('groupId'), limit);
      c.header('Cache-Control', 'no-store');
      return c.json({ audit });
    } catch (error) {
      return groupError(c, error);
    }
  });

  // #501 slice 3: the join-request approval queue. Reads and decisions are
  // admin-only in the service; refresh=1 polls WhatsApp authoritatively.

  app.get('/api/groups/:groupId/join-requests', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    try {
      const result = await groupAdmin.listJoinRequests(c.req.param('groupId'), {
        refresh: c.req.query('refresh') === '1',
        includeResolved: c.req.query('includeResolved') === '1',
      });
      c.header('Cache-Control', 'no-store');
      return c.json(result);
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.post('/api/groups/:groupId/join-requests/decide', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 16_384);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body) return c.json({ error: 'action and participants are required' }, 400);
    const action = body.action;
    if (action !== 'approve' && action !== 'reject') {
      return c.json({ error: 'action must be approve or reject' }, 400);
    }
    if (!Array.isArray(body.participants)) {
      return c.json({ error: 'participants must be an array of JIDs' }, 400);
    }
    try {
      const participants: string[] = [];
      for (const entry of body.participants) {
        if (typeof entry !== 'string') return c.json({ error: 'participants must be JID strings' }, 400);
        participants.push(deps.whatsappClient?.canonicalizeJid && !entry.endsWith('@lid')
          ? await deps.whatsappClient.canonicalizeJid(entry)
          : entry);
      }
      const result = await groupAdmin.decideJoinRequests(c.req.param('groupId'), action, participants, {
        source: 'ui',
      });
      c.header('Cache-Control', 'no-store');
      return c.json(result);
    } catch (error) {
      return groupError(c, error);
    }
  });

  // #501 slice 4: the owner-configured join-request auto-policy. Reads and
  // writes are admin-only in the service; validation is fail-closed there
  // too (invalid_policy → 400). List entries may be bare phone numbers.
  app.get('/api/groups/:groupId/join-policy', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    try {
      const policy = await groupAdmin.getJoinPolicy(c.req.param('groupId'));
      c.header('Cache-Control', 'no-store');
      return c.json({ policy });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.put('/api/groups/:groupId/join-policy', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 65_536);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body) return c.json({ error: 'policy fields are required', code: 'invalid_policy' }, 400);
    try {
      const canonicalList = async (value: unknown): Promise<string[] | undefined> => {
        if (value === undefined) return undefined;
        if (!Array.isArray(value)) return undefined;
        const list: string[] = [];
        for (const entry of value) {
          if (typeof entry !== 'string') return undefined;
          list.push(deps.whatsappClient?.canonicalizeJid && !entry.endsWith('@lid')
            ? await deps.whatsappClient.canonicalizeJid(entry)
            : entry);
        }
        return list;
      };
      const allowlist = await canonicalList(body.allowlist);
      const denylist = await canonicalList(body.denylist);
      if ((body.allowlist !== undefined && allowlist === undefined)
        || (body.denylist !== undefined && denylist === undefined)) {
        return c.json({ error: 'allowlist and denylist must be arrays of JID strings', code: 'invalid_policy' }, 400);
      }
      const result = await groupAdmin.updateJoinPolicy(c.req.param('groupId'), {
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(body.autoApprove === 'none' || body.autoApprove === 'allowlist' || body.autoApprove === 'all'
          ? { autoApprove: body.autoApprove } : {}),
        ...(typeof body.autoRejectDenylist === 'boolean' ? { autoRejectDenylist: body.autoRejectDenylist } : {}),
        ...(allowlist !== undefined ? { allowlist } : {}),
        ...(denylist !== undefined ? { denylist } : {}),
        ...(Array.isArray(body.approveMethods)
          ? { approveMethods: body.approveMethods.filter((entry): entry is string => typeof entry === 'string') }
          : {}),
        ...(typeof body.maxAutoDecisionsPerHour === 'number'
          ? { maxAutoDecisionsPerHour: body.maxAutoDecisionsPerHour } : {}),
        ...(typeof body.autoApproveDelayMs === 'number' ? { autoApproveDelayMs: body.autoApproveDelayMs } : {}),
      }, 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json(result);
    } catch (error) {
      return groupError(c, error);
    }
  });
}
