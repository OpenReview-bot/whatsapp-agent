import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import type { AgentVisibleOrigin } from './agent-origin';
import type { CampaignRevenueReport } from './rollup';
import {
  attributionSettingsWarnings, mergeAttributionSettings, parseAttributionSettingsPatch,
  type AttributionSettings,
} from './settings';
import type { ConversionHealth, ConversionSuppressionCounts } from './store';
import type { PendingClickCounts } from './types';
import type { PaymentEvidencePreview } from '../sales/payment-evidence';
import { emitAuditSafely, type AuditRecorder } from '../observability/settings-audit';

export interface OwnerAttributionSettingsDeps {
  read: () => AttributionSettings;
  save: (settings: AttributionSettings) => AttributionSettings;
  configured: () => { meta: boolean; google: boolean };
  pendingByPlatform: () => { meta: number; google: number };
}

export interface OwnerAttributionReport {
  brandId: string;
  read: () => CampaignRevenueReport;
  /**
   * #463: what was planned for the ad platforms, what went and what did not. Optional so a
   * runtime without the conversion outbox answers exactly as it did before.
   */
  ledger?: () => { idempotencyKey: string; eventName: string; state: string; attempts: number; suppressionReason?: string }[];
  /**
   * #463: how many conversions suppression held back, by reason. The owner sees the
   * conversions that deliberately never left, not only the ones that did.
   */
  suppressionCounts?: () => ConversionSuppressionCounts;
  /**
   * #463 slice b: funnel capture health — clicks waiting for their first inbound,
   * clicks bound to a conversation, and clicks that expired unbound. Aggregates
   * only; the report never carries a click id or ref token.
   */
  captureCounts?: () => PendingClickCounts;
  /** #463: per-platform sender health — pending/sent/dead/suppressed and the latest failure. */
  health?: () => ConversionHealth;
  /** #463: the owner's rules settings surface (stage rules, windows, sender toggles). */
  settings?: OwnerAttributionSettingsDeps;
  /** #463: the ledger retry action. Suppressed rows refuse inside the store. */
  retryConversion?: (idempotencyKey: string) => boolean;
  /** #463: contact-card origins for a bounded chat list; click ids never appear. */
  origins?: (chatIds: string[]) => Record<string, AgentVisibleOrigin | undefined>;
  readPaymentPreview?: () => PaymentEvidencePreview;
  /** #903: unified append-only audit log for attribution settings edits. */
  settingsAudit?: AuditRecorder;
}

const MAX_SETTINGS_BODY_BYTES = 16_384;
const MAX_ORIGIN_CHATS = 100;
const MAX_CHAT_ID_LENGTH = 128;

export function registerOwnerAttributionReport(
  app: Hono, report: OwnerAttributionReport, isOwner: (context: Context) => boolean
): void {
  const guard = (context: Context): Response | undefined => {
    context.header('Cache-Control', 'no-store');
    if (!isOwner(context)) return context.json({ error: 'Owner authentication required' }, 403);
    if (context.req.param('brandId') !== report.brandId) return context.json({ error: 'Attribution unavailable' }, 404);
    return undefined;
  };

  app.get('/api/sales/attribution/:brandId', (context) => {
    const refused = guard(context);
    if (refused) return refused;
    try {
      return context.json({
        ...report.read(),
        valueBasis: 'reported_deal_value_not_payments',
        ...(report.ledger ? { conversions: report.ledger() } : {}),
        ...(report.suppressionCounts ? { suppression: report.suppressionCounts() } : {}),
        ...(report.captureCounts ? { capture: report.captureCounts() } : {}),
        ...(report.health ? { health: report.health() } : {}),
      });
    } catch {
      return context.json({ error: 'Attribution report unavailable' }, 503);
    }
  });

  const settings = report.settings;
  if (settings) {
    const withWarnings = (current: AttributionSettings) => ({
      settings: current,
      warnings: attributionSettingsWarnings(current, {
        pendingByPlatform: settings.pendingByPlatform(),
        configured: settings.configured(),
      }),
      configured: settings.configured(),
    });
    app.get('/api/sales/attribution/:brandId/settings', (context) => {
      const refused = guard(context);
      if (refused) return refused;
      try {
        return context.json(withWarnings(settings.read()));
      } catch {
        return context.json({ error: 'Attribution settings unavailable' }, 503);
      }
    });
    app.put('/api/sales/attribution/:brandId/settings', async (context) => {
      const refused = guard(context);
      if (refused) return refused;
      let raw: unknown;
      try {
        raw = JSON.parse(await readRequestBodyTextWithCap(context.req.raw, MAX_SETTINGS_BODY_BYTES));
      } catch (err) {
        if (err instanceof MediaTooLargeError) return context.json({ error: 'settings payload too large' }, 413);
        return context.json({ error: 'invalid settings payload' }, 400);
      }
      const parsed = parseAttributionSettingsPatch(raw);
      if ('error' in parsed) return context.json({ error: parsed.error }, 400);
      try {
        const before = settings.read();
        const saved = settings.save(mergeAttributionSettings(before, parsed.patch));
        emitAuditSafely(report.settingsAudit, {
          actor: 'owner',
          resourceType: 'settings',
          resourceId: `attribution:${report.brandId}`,
          action: 'update',
          before,
          after: saved,
          summary: `Attribution settings (${report.brandId})`,
        });
        return context.json(withWarnings(saved));
      } catch {
        return context.json({ error: 'Attribution settings unavailable' }, 503);
      }
    });
  }

  const retryConversion = report.retryConversion;
  if (retryConversion) {
    app.post('/api/sales/attribution/:brandId/conversions/retry', async (context) => {
      const refused = guard(context);
      if (refused) return refused;
      let raw: unknown;
      try {
        raw = JSON.parse(await readRequestBodyTextWithCap(context.req.raw, MAX_SETTINGS_BODY_BYTES));
      } catch (err) {
        if (err instanceof MediaTooLargeError) return context.json({ error: 'retry payload too large' }, 413);
        return context.json({ error: 'invalid retry payload' }, 400);
      }
      const key = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? Object.fromEntries(Object.entries(raw)).idempotencyKey : undefined;
      if (typeof key !== 'string' || !key || key.length > 512) {
        return context.json({ error: 'idempotencyKey is required' }, 400);
      }
      try {
        const retried = retryConversion(key);
        return retried
          ? context.json({ retried: true })
          : context.json({ error: 'conversion cannot be retried' }, 409);
      } catch {
        return context.json({ error: 'Attribution report unavailable' }, 503);
      }
    });
  }

  const origins = report.origins;
  if (origins) {
    app.get('/api/sales/attribution/:brandId/origins', (context) => {
      const refused = guard(context);
      if (refused) return refused;
      const chatIds = (context.req.query('chatIds') ?? '')
        .split(',')
        .map((chatId) => chatId.trim())
        .filter((chatId) => chatId && chatId.length <= MAX_CHAT_ID_LENGTH)
        .slice(0, MAX_ORIGIN_CHATS);
      try {
        return context.json({ origins: origins(chatIds) });
      } catch {
        return context.json({ error: 'Attribution report unavailable' }, 503);
      }
    });
  }

  const readPaymentPreview = report.readPaymentPreview;
  if (readPaymentPreview) app.get('/api/sales/attribution/:brandId/payment-evidence', (context) => {
    const refused = guard(context);
    if (refused) return refused;
    try {
      return context.json({
        ...readPaymentPreview(),
        valueBasis: 'bounded_signed_store_payment_receipts',
        mode: 'preview_only',
      });
    } catch {
      return context.json({ error: 'Payment evidence unavailable' }, 503);
    }
  });
}
