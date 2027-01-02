/**
 * Owner-facing REST routes for persistent external MCP connections, curated
 * app/e-commerce presets, OAuth 2.1 callbacks, `/api/mcp-servers` hub CRUD,
 * and per-chat forced tool overrides + manual on-demand execution.
 */
import type { Context, Hono } from 'hono';
import { parseClaudeDesktopMcpJson } from '../mcp/claude-desktop-import';
import { MCP_CONNECTOR_PRESETS } from '../mcp/connector-catalog';
import type { McpChatToolOverride } from '../mcp/mcp-client-types';
import { isRecord } from '../mcp/records';
import { describeError } from '../observability/safe-log';
import type { ApiDependencies } from './api-dependencies';
import {
  buildTestConfig,
  mergePatchInput,
  oauthCallbackHtml,
  parseApprovalPolicy,
  parseChatToolUpdate,
  parseUpsertInput,
  readBoundedJson,
  withPresetToolDefaults,
} from './external-mcp-parsers';

export interface ExternalMcpRouteContext {
  isVerifiedDashboardOwner: (c: Context) => boolean;
}

export function registerExternalMcpRoutes(
  app: Hono,
  deps: Pick<ApiDependencies, 'mcpClientManager' | 'whatsappClient' | 'sse'>,
  context: ExternalMcpRouteContext,
): void {
  const requireOwner = (c: Context): Response | null => {
    if (context.isVerifiedDashboardOwner(c)) return null;
    return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
  };

  const handleCreateServer = async (c: Context): Promise<Response> => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const manager = deps.mcpClientManager;
    if (!manager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const body = await readBoundedJson(c);
    if (!body.ok) return body.response;
    try {
      if (isRecord(body.data) && (typeof body.data.mcpServersJson === 'string' || isRecord(body.data.mcpServers))) {
        const approvalPolicy = parseApprovalPolicy(body.data.approvalPolicy) ?? 'write_only';
        const rawSource = typeof body.data.mcpServersJson === 'string' ? body.data.mcpServersJson : body.data;
        const inputs = parseClaudeDesktopMcpJson(rawSource, approvalPolicy);
        const results = [];
        for (const item of inputs) {
          const saved = await manager.upsertServer(item);
          deps.sse.broadcast('mcp_updated', { serverId: saved.summary.id, name: saved.summary.name, status: saved.health.status });
          results.push(saved);
        }
        return c.json({ imported: results.length, servers: results }, 201);
      }
      const input = parseUpsertInput(body.data);
      if ('error' in input) return c.json({ error: input.error }, 400);
      const saved = await manager.upsertServer(withPresetToolDefaults(input));
      deps.sse.broadcast('mcp_updated', { serverId: saved.summary.id, name: saved.summary.name, status: saved.health.status });
      return c.json(saved, 201);
    } catch (err) {
      return c.json({ error: describeError(err) }, 400);
    }
  };

  const handlePatchServer = async (c: Context): Promise<Response> => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const manager = deps.mcpClientManager;
    if (!manager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const id = c.req.param('id');
    if (!id) return c.json({ error: 'Missing server id' }, 400);
    const existing = manager.getStoredConnection(id);
    if (!existing) return c.json({ error: 'MCP server not found' }, 404);
    const body = await readBoundedJson(c);
    if (!body.ok) return body.response;
    const merged = mergePatchInput(existing, body.data);
    if ('error' in merged) return c.json({ error: merged.error }, 400);
    try {
      const saved = await manager.upsertServer(merged);
      deps.sse.broadcast('mcp_updated', { serverId: saved.summary.id, name: saved.summary.name, status: saved.health.status });
      return c.json(saved);
    } catch (err) {
      return c.json({ error: describeError(err) }, 400);
    }
  };

  const handleTestExistingServer = async (c: Context): Promise<Response> => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const manager = deps.mcpClientManager;
    if (!manager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const id = c.req.param('id');
    if (!id) return c.json({ error: 'Missing server id' }, 400);
    const existing = manager.getStoredConnection(id);
    if (!existing) return c.json({ error: 'MCP server not found' }, 404);
    const cfg = manager.toServerConfigFromStored(existing);
    if (!cfg) return c.json({ error: 'MCP server configuration unavailable' }, 503);
    const result = await manager.testServerConfig(cfg);
    if (result.ok) {
      await manager.refreshServer(existing.id);
      deps.sse.broadcast('mcp_updated', { serverId: existing.id, name: existing.name, toolCount: result.tools.length });
    }
    return c.json({
      ...result,
      toolNames: result.tools.map((t) => t.rawToolName),
    }, result.ok ? 200 : 400);
  };

  const handleDeleteServer = async (c: Context): Promise<Response> => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const manager = deps.mcpClientManager;
    if (!manager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const id = c.req.param('id');
    if (!id) return c.json({ error: 'Missing server id' }, 400);
    const removed = await manager.removeServer(id);
    if (!removed) return c.json({ error: 'MCP server not found' }, 404);
    deps.sse.broadcast('mcp_updated', { removedId: id });
    return c.json({ ok: true });
  };

  // --- Canonical /api/mcp-servers hub endpoints ---
  app.get('/api/mcp-servers', (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const manager = deps.mcpClientManager;
    const healthList = manager?.getHealthReport() ?? [];
    const healthById = new Map<string, (typeof healthList)[number]>();
    const healthByName = new Map<string, (typeof healthList)[number]>();
    for (const h of healthList) {
      if (h.id) healthById.set(h.id, h);
      healthByName.set(h.name, h);
    }
    const stored = manager?.listStoredConnectionSummaries() ?? [];
    const servers = stored.map((summary) => {
      const health = healthById.get(summary.id) ?? healthByName.get(summary.name);
      return Object.assign({}, summary, {
        status: health?.status ?? (summary.enabled ? 'disconnected' : 'disabled'),
        toolCount: health?.toolCount ?? 0,
        resourceCount: health?.resourceCount ?? 0,
        circuitState: health?.circuitState ?? 'CLOSED',
        lastError: health?.lastError,
        lastPingAt: health?.lastPingAt,
        lastConnectedAt: health?.lastConnectedAt,
      });
    });
    return c.json({ servers, presetsCount: MCP_CONNECTOR_PRESETS.length });
  });
  app.post('/api/mcp-servers', handleCreateServer);
  app.post('/api/mcp-servers/:id/test', handleTestExistingServer);
  app.patch('/api/mcp-servers/:id', handlePatchServer);
  app.delete('/api/mcp-servers/:id', handleDeleteServer);

  // --- Existing /api/mcp/external/* endpoints ---
  app.get('/api/mcp/external', (c) => {
    const manager = deps.mcpClientManager;
    return c.json({
      servers: manager?.getHealthReport() ?? [],
      storedServers: context.isVerifiedDashboardOwner(c) ? (manager?.listStoredConnectionSummaries() ?? []) : [],
      tools: manager?.listAvailableTools() ?? [],
      resources: manager?.listAvailableResources() ?? [],
      presetsCount: MCP_CONNECTOR_PRESETS.length,
    });
  });

  app.get('/api/mcp/external/presets', (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    return c.json({ presets: MCP_CONNECTOR_PRESETS });
  });

  app.post('/api/mcp/external/servers/test', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    if (!deps.mcpClientManager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const body = await readBoundedJson(c);
    if (!body.ok) return body.response;
    const manager = deps.mcpClientManager;
    const config = buildTestConfig(body.data, (id) => manager.getStoredConnection(id));
    if ('error' in config) return c.json({ error: config.error }, 400);
    const result = await deps.mcpClientManager.testServerConfig(config);
    return c.json(result, result.ok ? 200 : 400);
  });

  app.post('/api/mcp/external/servers', handleCreateServer);
  app.post('/api/mcp/external/servers/:id/test', handleTestExistingServer);
  app.patch('/api/mcp/external/servers/:id', handlePatchServer);

  app.put('/api/mcp/external/servers/:id', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    if (!deps.mcpClientManager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const body = await readBoundedJson(c);
    if (!body.ok) return body.response;
    const input = parseUpsertInput(body.data, c.req.param('id'));
    if ('error' in input) return c.json({ error: input.error }, 400);
    try {
      const saved = await deps.mcpClientManager.upsertServer(input);
      deps.sse.broadcast('mcp_updated', { serverId: saved.summary.id, name: saved.summary.name, status: saved.health.status });
      return c.json(saved);
    } catch (err) {
      return c.json({ error: describeError(err) }, 400);
    }
  });

  app.delete('/api/mcp/external/servers/:id', handleDeleteServer);

  app.post('/api/mcp/external/servers/:id/reconnect', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    if (!deps.mcpClientManager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const health = await deps.mcpClientManager.reconnectServer(c.req.param('id'));
    if (!health) return c.json({ error: 'MCP server not found' }, 404);
    return c.json({ ok: true, health });
  });

  app.post('/api/mcp/external/servers/:id/disconnect', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    if (!deps.mcpClientManager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const ok = await deps.mcpClientManager.disconnectServer(c.req.param('id'));
    if (!ok) return c.json({ error: 'MCP server not found' }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/mcp/external/servers/:id/refresh', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    if (!deps.mcpClientManager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const ok = await deps.mcpClientManager.refreshServer(c.req.param('id'));
    return c.json({ ok }, ok ? 200 : 409);
  });

  app.put('/api/mcp/external/servers/:id/tools/:toolName', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    if (!deps.mcpClientManager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const body = await readBoundedJson(c);
    if (!body.ok) return body.response;
    const { isToolPolicy } = await import('../mcp/mcp-client-types');
    if (!isToolPolicy(body.data)) return c.json({ error: 'Invalid tool policy' }, 400);
    const ok = await deps.mcpClientManager.updateToolPolicy(c.req.param('id'), c.req.param('toolName'), body.data);
    if (!ok) return c.json({ error: 'MCP server not found' }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/mcp/external/servers/:id/oauth/start', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    if (!deps.mcpClientManager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    try {
      const result = await deps.mcpClientManager.startOAuthFlow(c.req.param('id'));
      return c.json(result);
    } catch (err) {
      return c.json({ error: describeError(err) }, 400);
    }
  });

  app.get('/api/mcp/external/oauth/callback', async (c) => {
    if (!deps.mcpClientManager) {
      return c.html(oauthCallbackHtml(false, 'MCP client manager is unavailable.'), 503);
    }
    const state = c.req.query('state') ?? '';
    const code = c.req.query('code') ?? '';
    if (c.req.query('error')) {
      return c.html(oauthCallbackHtml(false, 'The authorization provider declined or cancelled the request.'), 400);
    }
    if (!state || !code) {
      return c.html(oauthCallbackHtml(false, 'Missing authorization code or state parameter.'), 400);
    }
    try {
      const completed = await deps.mcpClientManager.completeOAuthCallback(state, code);
      deps.sse.broadcast('mcp_updated', {
        serverId: completed.serverId,
        name: completed.serverName,
        status: completed.health.status,
      });
      // Authorization can succeed while the connection itself still fails or waits for a retry.
      return completed.health.status === 'connected'
        ? c.html(oauthCallbackHtml(true, 'Authorization succeeded and the MCP connection is now active. You can close this tab.'))
        : c.html(oauthCallbackHtml(true, 'Authorization succeeded, but the connection is not up yet. Check its status in Integrations.'));
    } catch {
      return c.html(oauthCallbackHtml(false, 'Authorization could not be completed. Verify the state and retry from Integrations.'), 400);
    }
  });

  const resolveChatId = async (raw: string) =>
    deps.whatsappClient?.canonicalizeJid ? deps.whatsappClient.canonicalizeJid(raw) : raw;

  app.get('/api/chats/:chatId/mcp-tools', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const chatId = await resolveChatId(c.req.param('chatId'));
    const manager = deps.mcpClientManager;
    return c.json({
      chatId,
      overrides: manager?.getChatToolOverrides(chatId) ?? [],
      availableTools: manager?.listAvailableTools() ?? [],
    });
  });

  app.put('/api/chats/:chatId/mcp-tools', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    if (!deps.mcpClientManager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const chatId = await resolveChatId(c.req.param('chatId'));
    const body = await readBoundedJson(c);
    if (!body.ok) return body.response;
    if (!isRecord(body.data) || !Array.isArray(body.data.forcedTools)) {
      return c.json({ error: 'forcedTools array is required' }, 400);
    }
    const overrides: McpChatToolOverride[] = [];
    for (const item of body.data.forcedTools) {
      if (
        isRecord(item)
        && typeof item.namespacedName === 'string'
        && item.namespacedName.trim()
        && (item.mode === 'once' || item.mode === 'always' || item.mode === 'prefer')
      ) {
        const entry: McpChatToolOverride = { namespacedName: item.namespacedName.trim(), mode: item.mode };
        if (typeof item.note === 'string' && item.note.trim()) entry.note = item.note.trim().slice(0, 300);
        overrides.push(entry);
      }
    }
    const saved = deps.mcpClientManager.setChatToolOverrides(chatId, overrides);
    deps.sse.broadcast('chat_updated', { chatId, mcpToolOverrides: saved });
    return c.json({ chatId, overrides: saved });
  });

  // One entry at a time, applied to the stored list, so an open chat panel can never restore a
  // `once` override the agent already used up.
  app.patch('/api/chats/:chatId/mcp-tools', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    if (!deps.mcpClientManager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const chatId = await resolveChatId(c.req.param('chatId'));
    const body = await readBoundedJson(c);
    if (!body.ok) return body.response;
    const update = parseChatToolUpdate(body.data);
    if ('error' in update) return c.json({ error: update.error }, 400);
    const saved = deps.mcpClientManager.updateChatToolOverride(chatId, update);
    deps.sse.broadcast('chat_updated', { chatId, mcpToolOverrides: saved });
    return c.json({ chatId, overrides: saved });
  });

  app.post('/api/chats/:chatId/mcp-tools/run', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    if (!deps.mcpClientManager) return c.json({ error: 'MCP client manager unavailable' }, 503);
    const chatId = await resolveChatId(c.req.param('chatId'));
    const body = await readBoundedJson(c);
    if (!body.ok) return body.response;
    if (!isRecord(body.data) || typeof body.data.namespacedName !== 'string' || !body.data.namespacedName.trim()) {
      return c.json({ error: 'namespacedName is required' }, 400);
    }
    const args = isRecord(body.data.args) ? body.data.args : {};
    const result = await deps.mcpClientManager.callTool(body.data.namespacedName.trim(), args, {
      customerChatId: chatId,
      approvalSatisfied: true,
    });
    return c.json(result, result.ok ? 200 : 502);
  });
}
