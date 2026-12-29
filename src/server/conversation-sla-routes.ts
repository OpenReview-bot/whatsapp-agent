/**
 * #899: owner routes for the conversation SLA escalation ladder.
 * Kept in a dedicated sibling file so api.ts stays minimal.
 */
import type { Hono } from 'hono';
import {
  SLA_AUTO_RESUME_FLAG,
  SLA_AUTO_RESUME_KILL_SWITCH_FLAG,
  isSlaStage,
  validateSlaSettingsPatch,
} from '../domain/conversation-sla';
import type { ApiDependencies } from './api-dependencies';
import { SETTINGS_REGISTRY } from '../domain/settings-registry-catalog';
import type { InstallLayer } from '../domain/settings-install-layer';
import { lockedKeys } from './settings-registry-routes';

export interface ConversationSlaRouteDeps {
  memoryStore: Pick<ApiDependencies['memoryStore'], 'getConversationSlaStore'>;
  whatsappClient?: ApiDependencies['whatsappClient'];
  slaSweeper?: ApiDependencies['slaSweeper'];
  /** #928: install-locked settings refuse an owner write here too. */
  installLayer?: () => InstallLayer;
}

export function registerConversationSlaRoutes(app: Hono, deps: ConversationSlaRouteDeps): void {
  const slaStore = () => deps.memoryStore.getConversationSlaStore();

  app.get('/api/sla/settings', (c) => {
    const settings = slaStore().getSettings();
    return c.json({
      settings,
      flags: {
        envAutoResumeEnabled: deps.slaSweeper
          ? deps.slaSweeper.isAutoResumeFlagEnabled()
          : process.env[SLA_AUTO_RESUME_FLAG] === '1',
        envKillSwitchActive: deps.slaSweeper
          ? deps.slaSweeper.isAutoResumeKillSwitchActive()
          : process.env[SLA_AUTO_RESUME_KILL_SWITCH_FLAG] === '1',
        flagName: SLA_AUTO_RESUME_FLAG,
        killSwitchFlagName: SLA_AUTO_RESUME_KILL_SWITCH_FLAG,
      },
    });
  });

  app.put('/api/sla/settings', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const validated = validateSlaSettingsPatch(body);
    if (!validated.ok) return c.json({ error: validated.error }, 400);
    const locked = deps.installLayer ? lockedKeys(SETTINGS_REGISTRY, deps.installLayer(), Object.keys(validated.patch).map((key) => `sla.${key}`)) : [];
    if (locked.length) return c.json({ error: `Locked by the install: ${locked.join(', ')}` }, 409);
    const settings = slaStore().saveSettings(validated.patch);
    return c.json({ success: true, settings });
  });

  app.get('/api/sla/states', (c) => {
    const stageParam = c.req.query('stage');
    if (stageParam !== undefined && !isSlaStage(stageParam)) {
      return c.json({ error: 'Invalid SLA stage' }, 400);
    }
    const breachedOnly = c.req.query('breached') === '1';
    const activeOnly = c.req.query('active') !== '0';
    const limitParam = Number(c.req.query('limit') ?? 100);
    const states = slaStore().listStates({
      stage: stageParam,
      breachedOnly,
      activeOnly,
      limit: Number.isFinite(limitParam) ? limitParam : 100,
    });
    return c.json({ states });
  });

  app.get('/api/chats/:chatId/sla', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const store = slaStore();
    const state = store.getState(chatId) ?? null;
    const notificationsSent = state ? store.countCycleNotifications(chatId, state.cycleId) : 0;
    return c.json({ chatId, state, notificationsSent });
  });

  app.post('/api/sla/sweep', async (c) => {
    if (!deps.slaSweeper) return c.json({ error: 'sla_sweeper_unavailable' }, 503);
    const summary = await deps.slaSweeper.sweep();
    return c.json({ success: true, summary });
  });
}
