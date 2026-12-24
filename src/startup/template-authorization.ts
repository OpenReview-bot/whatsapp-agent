import type { CapabilityEngine } from '../agent/capabilities-api';
import type { OwnerAgenda } from '../agenda/owner-agenda';
import type { AgendaDeliveryOutcome } from '../agenda/message-delivery';
import type { MemoryStore } from '../domain/memory-store';
import type { VerifiedTemplateAuthorization } from '../domain/send-intent-service';
import type { SendIntent } from '../domain/send-ledger';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import type { FableWhatsAppAgentOptions } from '../startup/agent-options';

/** Values wireTemplateAuthorization reads from createFableWhatsAppAgent. */
export interface WireTemplateAuthorizationDeps {
  memoryStore: MemoryStore;
  metaClient: MetaCloudApi | undefined;
  transportMode: 'baileys' | 'meta-cloud';
  whatsappClient: WhatsAppSocketClient | undefined;
  options: FableWhatsAppAgentOptions;
  recipientDirectory: ContactIdentityDirectory | undefined;
  brandId: string | undefined;
  capabilities: CapabilityEngine;
}

/** Builds the service-window, reaction and template-authorization helpers the send-intent service and agenda use. */
export function wireTemplateAuthorization(deps: WireTemplateAuthorizationDeps) {
  const {
    memoryStore, metaClient, transportMode, whatsappClient, options, recipientDirectory, brandId,
    capabilities
  } = deps;
  // Meta's 24-hour service window opens with the customer's latest inbound message.
  const lastInboundAtMs = (chatId: string): number => memoryStore.getMessages(chatId, 100)
    .filter(message => !message.isFromMe)
    .reduce((latest, message) => Math.max(latest, message.timestamp), 0);
  // #259: both transports can send voice replies and reactions.
  const voiceTransportReady = metaClient !== undefined || (transportMode === 'baileys' && whatsappClient !== undefined);
  const sendChatReaction = metaClient
    ? (chatId: string, messageId: string, emoji: string) =>
      metaClient.sendReaction({ to: chatId, messageId, emoji, lastInboundAtMs: lastInboundAtMs(chatId) })
    : whatsappClient
      ? (chatId: string, messageId: string, emoji: string) => whatsappClient.sendReaction(chatId, messageId, emoji)
      : undefined;

  // #461 remainder: agenda reminder template sends re-verify at dispatch
  // against live agenda state — the delivery is still live, the booking
  // still stands at the same start, the configured template still matches
  // the intent, and the synced registry still calls it approved. Agenda
  // fails closed with no synced approval record. Reminders are
  // transactional (the customer booked), so proactive quiet hours do not
  // gate them; relevance expires at the appointment start.
  const agendaForTemplateVerify: { current?: ReturnType<MemoryStore['createOwnerAgenda']> } = {};
  const verifyAgendaTemplateAuthorization = async (
    intent: SendIntent, now: number
  ): Promise<VerifiedTemplateAuthorization> => {
    const agenda = agendaForTemplateVerify.current;
    if (!agenda || intent.sourceKind !== 'autopilot' || intent.actionKind !== 'template' ||
        !intent.template || !intent.templateEligibility) {
      throw new Error('Trusted agenda template authorization is unavailable');
    }
    const context = agenda.reminderDispatchContext(intent.sourceId);
    if (!context) throw new Error('Agenda reminder delivery no longer exists');
    const { delivery, reservation, chatId: reminderChatId } = context;
    const configured = agenda.reminderTransports().whatsappTemplate;
    const record = memoryStore.getMetaTemplateStore().getTemplate(intent.template.name, intent.template.languageCode);
    if (delivery.kind !== 'reminder' || delivery.channel !== 'whatsapp' ||
        reminderChatId !== intent.chatId ||
        reservation.status !== 'confirmed' || reservation.startMs !== delivery.startMs ||
        reservation.startMs <= now ||
        !configured || configured.name !== intent.template.name ||
        configured.languageCode !== intent.template.languageCode ||
        !record || record.status !== 'approved' || record.missingSince !== undefined ||
        intent.templateEligibility.consentRef !== `agenda-booking:${reservation.id}` ||
        intent.templateEligibility.optedInAtMs !== delivery.createdAtMs ||
        intent.templateEligibility.sourceWorkflowId !== 'agenda-reminder') {
      throw new Error('Agenda reminder consent, booking or template authorization revoked');
    }
    return {
      consentRef: intent.templateEligibility.consentRef,
      optedInAtMs: delivery.createdAtMs,
      approvedTemplate: { name: record.name, languageCode: record.language },
      sourceWorkflowId: 'agenda-reminder',
      relevant: true,
      relevanceVerifiedAtMs: now,
      relevanceExpiresAtMs: Math.min(reservation.startMs, now + 5 * 60_000),
      quietHours: { from: 0, to: 0, timeZone: 'UTC' },
    };
  };

  // Late-bound agenda handle: the template verifier is wired before the
  // agenda exists, and fails closed until it does.
  const agendaRef: { current?: OwnerAgenda } = {};

  // Maps a ledger outcome to the agenda delivery vocabulary (#461): a
  // dispatch-time template/identity refusal holds the delivery with its
  // reason for the owner; anything else is a bounded transport failure.
  const agendaOutcomeFromIntent = (state: string, intentId: string): AgendaDeliveryOutcome => {
    if (state === 'accepted' || state === 'delivered' || state === 'read') return { state: 'sent' };
    const reason = memoryStore.getSendLedger().getEvents(intentId).at(-1)?.reason ?? '';
    if (/template|authorization|identity|binding/i.test(reason)) {
      return { state: 'held', holdReason: `dispatch_blocked: ${reason.slice(0, 400)}` };
    }
    return { state: 'failed' };
  };

  // The template ledger rechecks fresh owner evidence after the durable intent is claimed.
  // A scheduled trigger, including its original consent reference, never proves eligibility.
  const verifyProactiveTemplateAuthorization = async (
    intent: SendIntent, now: number
  ): Promise<VerifiedTemplateAuthorization> => {
    const source = intent.sourceId.match(/^a08:([a-f0-9]{64})$/);
    if (!source || intent.sourceKind !== 'autopilot' || intent.sourceRevision !== 1 ||
        intent.actionKind !== 'template' || !options.proactiveEligibility ||
        !recipientDirectory || !brandId || !intent.template || !intent.templateEligibility) {
      throw new Error('Trusted proactive template authorization is unavailable');
    }
    const triggerId = source[1];
    if (!triggerId) {
      throw new Error('Trusted proactive template authorization is unavailable');
    }
    const trigger = capabilities.followups.get(triggerId);
    const alias = recipientDirectory.resolve({ brandId, jid: intent.chatId });
    if (!trigger || trigger.status !== 'attempting' || trigger.brandId !== brandId ||
        !alias || alias.kind !== 'direct' || alias.contactId !== trigger.contactId ||
        !trigger.consentRef ||
        trigger.consentRef !== intent.templateEligibility.consentRef ||
        trigger.sourceWorkflowId !== intent.templateEligibility.sourceWorkflowId ||
        trigger.templateRef !== intent.template.name) {
      throw new Error('Proactive source or recipient identity changed');
    }
    const live = await options.proactiveEligibility(trigger, now);
    if (live.channel !== 'meta-cloud' || !Object.is(live.optIn, true) ||
        !Object.is(live.templateApproved, true) || live.contactJid !== intent.chatId ||
        live.optedInAtMs !== intent.templateEligibility.optedInAtMs ||
        live.template?.name !== intent.template.name ||
        live.template?.languageCode !== intent.template.languageCode ||
        !live.relevance || !Object.is(live.relevance.relevant, true) ||
        live.relevance.sourceWorkflowId !== trigger.sourceWorkflowId) {
      throw new Error('Proactive consent, recipient or template authorization revoked');
    }
    return {
      consentRef: trigger.consentRef,
      optedInAtMs: live.optedInAtMs,
      approvedTemplate: {
        name: live.template.name,
        languageCode: live.template.languageCode
      },
      sourceWorkflowId: trigger.sourceWorkflowId,
      relevant: true,
      relevanceVerifiedAtMs: live.relevance.verifiedAtMs,
      relevanceExpiresAtMs: live.relevance.expiresAtMs,
      quietHours: {
        from: live.quietHours.from,
        to: live.quietHours.to,
        timeZone: live.timeZone
      }
    };
  };
  return { verifyAgendaTemplateAuthorization, agendaRef, verifyProactiveTemplateAuthorization, sendChatReaction, voiceTransportReady, lastInboundAtMs, agendaForTemplateVerify, agendaOutcomeFromIntent };
}
