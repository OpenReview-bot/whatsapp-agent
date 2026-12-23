/**
 * Workspace and data lifecycle routes, moved out of api.ts (#270) with no behavior change: storage
 * stats, cache cleanup and the targeted resets (all, session, chats, drafts, memories, learning,
 * cache).
 */
import type { Hono } from 'hono';
import { releasePairingLease } from '../accounts/pairing-gate';
import { ConversationWorkPendingError } from '../domain/db';
import type { ApiDependencies } from './api';
import { cleanWorkspaceData } from './workspace-cleaner';

export type WorkspaceRouteDeps = Pick<ApiDependencies,
  'memoryStore' | 'whatsappClient' | 'transportMode' | 'accountRegistry' | 'accountId' | 'dualMemoryManager' | 'sse'>;

export interface WorkspaceRouteContext {
  /** The runtime data directory the workspace cleaner works on. */
  getWorkspaceDataDir: () => string;
}

export function registerWorkspaceRoutes(app: Hono, deps: WorkspaceRouteDeps, context: WorkspaceRouteContext): void {
  const { getWorkspaceDataDir } = context;
  app.get('/api/workspace/stats', (c) => {
    const stats = deps.memoryStore.getStorageStats();
    const wsState = deps.whatsappClient?.getState();
    return c.json({
      ...stats,
      connectionState: wsState?.state ?? null,
      connectedUser: wsState?.connectedUser ?? null,
      transportMode: deps.transportMode ?? 'baileys'
    });
  });

  app.post('/api/workspace/clean', (c) => {
    const cleanResult = cleanWorkspaceData(getWorkspaceDataDir());
    deps.memoryStore.checkpointAndVacuum();
    return c.json({
      success: cleanResult.success,
      freedBytes: cleanResult.freedBytes,
      cleanedItems: cleanResult.cleanedItems
    });
  });

  app.post('/api/workspace/reset', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const target = String(body?.target || 'all');

    if (target === 'all') {
      await deps.whatsappClient?.disconnect(true);
      releasePairingLease(deps.accountRegistry, deps.accountId);
      const resetResult = deps.memoryStore.resetAll();
      deps.dualMemoryManager?.resetLearning();
      const cleanResult = cleanWorkspaceData(getWorkspaceDataDir());
      deps.sse.broadcast('workspace_reset', { target: 'all' });
      return c.json({
        success: true,
        target: 'all',
        clearedTables: resetResult.clearedTables,
        freedBytes: cleanResult.freedBytes
      });
    }

    if (target === 'session') {
      await deps.whatsappClient?.disconnect(true);
      releasePairingLease(deps.accountRegistry, deps.accountId);
      deps.sse.broadcast('workspace_reset', { target: 'session' });
      return c.json({ success: true, target: 'session' });
    }

    if (target === 'chats') {
      try {
        const result = deps.memoryStore.clearAllChats();
        deps.sse.broadcast('workspace_reset', { target: 'chats' });
        deps.sse.broadcast('chat_updated', {});
        return c.json({ success: true, target: 'chats', details: result });
      } catch (error) {
        if (error instanceof ConversationWorkPendingError) return c.json({ error: error.message }, 409);
        throw error;
      }
    }

    if (target === 'drafts') {
      const deleted = deps.memoryStore.clearAllDrafts();
      deps.sse.broadcast('workspace_reset', { target: 'drafts' });
      deps.sse.broadcast('draft_updated', {});
      return c.json({ success: true, target: 'drafts', deleted });
    }

    if (target === 'memories') {
      const result = deps.memoryStore.clearAllMemories();
      deps.sse.broadcast('workspace_reset', { target: 'memories' });
      return c.json({ success: true, target: 'memories', details: result });
    }

    if (target === 'learning') {
      deps.dualMemoryManager?.resetLearning();
      const result = deps.memoryStore.clearAllLearning();
      deps.sse.broadcast('workspace_reset', { target: 'learning' });
      return c.json({ success: true, target: 'learning', details: result });
    }

    if (target === 'cache') {
      const cleanResult = cleanWorkspaceData(getWorkspaceDataDir());
      deps.memoryStore.checkpointAndVacuum();
      return c.json({ success: true, target: 'cache', freedBytes: cleanResult.freedBytes });
    }

    return c.json({ error: `Unknown reset target '${target}'. Allowed: all, session, chats, drafts, memories, learning, cache` }, 400);
  });
}
