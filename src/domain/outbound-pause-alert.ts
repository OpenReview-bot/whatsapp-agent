/**
 * #719: tell the owner on WhatsApp when the outbound gate pauses proactive
 * sending by itself. Until now an auto-pause showed only on the dashboard,
 * the event catalog and SSE, so an owner away from the dashboard learned of
 * it when follow-ups and broadcasts had already stopped.
 *
 * Replies to customers keep flowing during a pause; only agent-initiated
 * sends wait. The alert says exactly that and names the reason. It goes once
 * per pause (the logical id carries the pause time), only for automatic
 * pauses (a manual pause was the owner's own act), and it never throws into
 * the gate: delivery runs after the current dispatch finishes.
 */
import type { OutboundPauseReason } from './outbound-budget';
import { describeError, logEvent } from '../observability/safe-log';

export type OwnerAlertSend = (chatId: string, text: string, logicalId: string) => Promise<void>;

export interface OutboundPauseAlertDeps {
  /** The owner's own chat id, or undefined when no owner number is configured. */
  ownerChatId: () => string | undefined;
  send: OwnerAlertSend;
  /** Persona language, such as ar-EG or en; Arabic for any ar-* value. */
  language: () => string;
  /** Runs the delivery later; defaults to a macrotask so the gate's own dispatch finishes first. */
  schedule?: (work: () => void) => void;
}

const REASONS_EN: Record<Exclude<OutboundPauseReason, 'manual'>, string> = {
  restriction: 'WhatsApp reported a restriction on this number',
  opt_out_spike: 'many contacts opted out in a short time',
  disconnect_spike: 'the number disconnected several times in a short time',
  low_reply_rate: 'few contacts are replying to messages the agent started',
};

const REASONS_AR: Record<Exclude<OutboundPauseReason, 'manual'>, string> = {
  restriction: 'واتساب أبلغ عن تقييد على هذا الرقم',
  opt_out_spike: 'عددًا كبيرًا من العملاء طلبوا إيقاف الرسائل خلال وقت قصير',
  disconnect_spike: 'الرقم انقطع اتصاله أكثر من مرة خلال وقت قصير',
  low_reply_rate: 'قلة من العملاء يردون على الرسائل التي بدأها المساعد',
};

function isAutoReason(value: unknown): value is Exclude<OutboundPauseReason, 'manual'> {
  return value === 'restriction' || value === 'opt_out_spike' || value === 'disconnect_spike' || value === 'low_reply_rate';
}

/** The alert text, in the persona's language. */
export function outboundPauseAlertText(reason: Exclude<OutboundPauseReason, 'manual'>, language: string): string {
  if (language.toLowerCase().startsWith('ar')) {
    return `توقف الإرسال الاستباقي تلقائيًا لأن ${REASONS_AR[reason]}. الردود على العملاء مستمرة، أما المتابعات والرسائل الجماعية والتذكيرات فتنتظر حتى تعيد تشغيل الإرسال من لوحة التحكم.`;
  }
  return `Proactive sending paused itself because ${REASONS_EN[reason]}. Replies to customers continue; follow-ups, broadcasts and reminders wait until you resume sending from the dashboard.`;
}

/** Returns the handler to call with each outbound gate catalog event. */
export function createOutboundPauseAlerter(deps: OutboundPauseAlertDeps): (event: string, data: Record<string, unknown>) => void {
  const schedule = deps.schedule ?? ((work: () => void) => { setTimeout(work, 0); });
  return (event, data) => {
    if (event !== 'outbound.paused' || data.pausedBy !== 'auto' || !isAutoReason(data.reason)) return;
    const owner = deps.ownerChatId();
    if (!owner) {
      logEvent('warn', 'outbound_pause_alert_skipped', { reason: 'no_owner_number' });
      return;
    }
    const reason = data.reason;
    const accountKey = typeof data.accountKey === 'string' ? data.accountKey : 'default';
    const pausedAt = typeof data.pausedAt === 'number' ? data.pausedAt : 0;
    const text = outboundPauseAlertText(reason, deps.language());
    schedule(() => {
      deps.send(owner, text, `outbound_pause:${accountKey}:${pausedAt}`).catch((error: unknown) => {
        logEvent('warn', 'outbound_pause_alert_failed', { error: describeError(error) });
      });
    });
  };
}
