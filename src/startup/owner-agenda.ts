import type { CapabilityEngine } from '../agent/capabilities-api';
import type { CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';
import { type ProactiveIntelligenceStore, deterministicOpportunityId } from '../agent/proactive-intelligence-store';
import { ProactiveCoordinator } from '../agent/proactive-coordinator';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { OwnerAgenda } from '../agenda/owner-agenda';
import { AGENDA_TEMPLATE_WORKFLOW_ID, type AgendaDeliveryOutcome, type AgendaOutboundMessage } from '../agenda/message-delivery';
import { RecipientBindingChangedError } from '../identity/contact-directory';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { BroadcastStore } from '../domain/broadcast-store';
import type { SSEBroadcaster } from '../server/sse';
import { isWhatsAppServiceChat } from '../transport/service-chats';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import type { JepaWorldModel } from '../ai/jepa-world-model';
import { describeError, logEvent } from '../observability/safe-log';
import { renderInteractiveFallbackText } from '../domain/interactive-message';
import type { FableWhatsAppAgentOptions } from '../startup/agent-options';

// #461: optional public origin for absolutizing waitlist claim links in
// WhatsApp offer messages; linear validation, https only, no path/query.
function publicBookingBaseUrl(): string | null {
  const raw = process.env.WA_PUBLIC_BOOKING_BASE_URL?.trim();
  if (!raw || raw.length > 200 || !raw.startsWith('https://')) return null;
  const originHost = raw.slice('https://'.length).replace(/\/$/, '');
  if (!originHost || originHost.includes('/') || originHost.includes('?') ||
      originHost.includes('#') || originHost.includes('@')) return null;
  for (let i = 0; i < originHost.length; i++) {
    const ch = originHost.charAt(i);
    const ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') ||
      ch === '.' || ch === '-' || ch === ':';
    if (!ok) return null;
  }
  return `https://${originHost}`;
}
/** Values wireOwnerAgenda reads from createFableWhatsAppAgent. */
export interface WireOwnerAgendaDeps {
  options: FableWhatsAppAgentOptions;
  dashboardToken: string;
  brandId: string | undefined;
  memoryStore: MemoryStore;
  ceoSettings: CeoExecutiveSettingsStore;
  transportMode: 'baileys' | 'meta-cloud';
  recipientDirectory: ContactIdentityDirectory | undefined;
  capabilities: CapabilityEngine;
  metaClient: MetaCloudApi | undefined;
  lastInboundAtMs: (chatId: string) => number;
  sendIntents: SendIntentService;
  moderatorAgent: ModeratorAgent;
  agendaForTemplateVerify: { current?: OwnerAgenda | undefined; };
  proactiveIntelligenceStore: ProactiveIntelligenceStore;
  learningBrandId: string;
  agendaOutcomeFromIntent: (state: string, intentId: string) => AgendaDeliveryOutcome;
  sse: SSEBroadcaster;
  agendaRef: { current?: OwnerAgenda | undefined; };
  broadcastStore: BroadcastStore;
  jepaWorldModel: JepaWorldModel | undefined;
}

/** Builds the owner agenda, its booking lane and tick, and the proactive coordinator that reads it. */
export function wireOwnerAgenda(deps: WireOwnerAgendaDeps) {
  const {
    options, dashboardToken, brandId, memoryStore, ceoSettings, transportMode, recipientDirectory,
    capabilities, metaClient, lastInboundAtMs, sendIntents, moderatorAgent, agendaForTemplateVerify,
    proactiveIntelligenceStore, learningBrandId, agendaOutcomeFromIntent, sse, agendaRef, broadcastStore,
    jepaWorldModel
  } = deps;
  const ownerAgenda = (options.ownerAgendaEnabled ?? process.env.WA_OWNER_AGENDA_ENABLED === '1') &&
    dashboardToken.trim() && brandId
    ? memoryStore.createOwnerAgenda(brandId, (jid) => {
      if (!memoryStore.getChat(jid) || isWhatsAppServiceChat(jid) || ceoSettings.isVerifiedCeoSender(jid)) return false;
      const phone = jid.split('@')[0];
      if (ceoSettings.listRoster(true).some(member => member.phone.replace(/\D/g, '') === phone)) return false;
      return transportMode !== 'meta-cloud' || recipientDirectory?.resolve({ brandId, jid })?.kind === 'direct';
    }, {
      salesPipeline: capabilities.salesPipeline,
      // #461 reminder channels: global engagement opt-out suppresses
      // email/SMS too; copy locale follows the chat's Arabic signal.
      isContactOptedOut: (jid) => capabilities.followups.isOptedOut(brandId, jid),
      // #461 ledger unification: WhatsApp reminders send through the
      // SendLedger under the agenda delivery id as source identity.
      whatsappReminder: {
        transportKind: metaClient ? 'meta-cloud' as const : 'baileys' as const,
        lastInboundAtMs: (chatId) => lastInboundAtMs(chatId),
        templateRegistry: (name, languageCode) => {
          const record = memoryStore.getMetaTemplateStore().getTemplate(name, languageCode);
          return record ? {
            status: record.status,
            missing: record.missingSince !== undefined,
            bodyVariableCount: record.bodyVariableCount,
            headerVariableCount: record.headerVariableCount,
            headerFormat: record.headerFormat,
            urlButtonVariable: record.buttons?.some(b => b.urlHasVariable) ?? false,
          } : undefined;
        },
        submit: async ({ deliveryId, chatId, text, revision, expiresAtMs }) => {
          const result = await sendIntents.sendSystemText({
            sourceKind: 'autopilot', sourceId: deliveryId, sourceRevision: revision,
            actionKind: 'text', chatId, text,
            policyRevision: moderatorAgent.getPolicy().version, expiresAt: expiresAtMs,
          });
          return {
            intentId: result.intent.id, state: result.intent.state,
            nativeMessageId: result.intent.nativeMessageId ?? null, route: 'text' as const,
          };
        },
        // #461 remainder: out-of-window reminders ride the approved
        // template. Only exposed when the template transport can actually
        // dispatch (Meta + recipient directory); otherwise the agenda
        // holds with template_unapproved instead of burning retries.
        ...(metaClient && recipientDirectory ? {
          submitTemplate: async ({ deliveryId, chatId, text, revision, expiresAtMs, nowMs, template }) => {
            const context = agendaForTemplateVerify.current?.reminderDispatchContext(deliveryId);
            const result = await sendIntents.sendTemplate({
              sourceKind: 'autopilot', sourceId: deliveryId, sourceRevision: revision,
              actionKind: 'template', chatId, text,
              policyRevision: moderatorAgent.getPolicy().version,
              // Template intents cap at a 1h TTL; dispatch is immediate and
              // retries re-submit under fresh revisions.
              expiresAt: Math.min(expiresAtMs, nowMs + 55 * 60_000),
              template,
              templateEligibility: {
                consentRef: `agenda-booking:${context?.reservation.id ?? deliveryId}`,
                optedInAtMs: context?.delivery.createdAtMs ?? nowMs,
                sourceWorkflowId: 'agenda-reminder',
                relevanceVerifiedAtMs: nowMs,
                quietHours: { from: 0, to: 0, timeZone: 'UTC' },
              },
            });
            return {
              intentId: result.intent.id, state: result.intent.state,
              nativeMessageId: result.intent.nativeMessageId ?? null, route: 'template' as const,
              policyDenied: memoryStore.getSendLedger().getEvents(result.intent.id)
                .some(e => e.reason === 'template_policy_denied'),
            };
          },
        } : {}),
        lookupBySource: ({ deliveryId, revision }) => {
          for (const actionKind of ['template', 'text'] as const) {
            const saved = memoryStore.getSendLedger().getBySource({
              sourceKind: 'autopilot', sourceId: deliveryId, sourceRevision: revision, actionKind,
            });
            if (saved) return {
              intentId: saved.id, state: saved.state, nativeMessageId: saved.nativeMessageId ?? null,
              route: actionKind,
              policyDenied: memoryStore.getSendLedger().getEvents(saved.id)
                .some(e => e.reason === 'template_policy_denied'),
            };
          }
          return undefined;
        },
        lookupById: (intentId) => {
          const saved = memoryStore.getSendLedger().getIntent(intentId);
          return saved ? {
            intentId: saved.id, state: saved.state, nativeMessageId: saved.nativeMessageId ?? null,
            route: saved.actionKind === 'template' ? 'template' as const : 'text' as const,
            policyDenied: memoryStore.getSendLedger().getEvents(saved.id)
              .some(e => e.reason === 'template_policy_denied'),
          } : undefined;
        },
      },
      // Backfill: what the pre-unification proactive path already did
      // with this reservation's reminder (opportunity → follow-up/draft).
      legacyWhatsAppReminder: (reservationId, contactId) => {
        const opportunity = proactiveIntelligenceStore.getOpportunity(
          deterministicOpportunityId('reservation_upcoming', learningBrandId, contactId, `res:${reservationId}`));
        if (!opportunity) return { state: 'none' as const };
        if (opportunity.state === 'sent') {
          const trigger = capabilities.followups.getByWorkflow(learningBrandId, opportunity.id);
          const intent = trigger ? memoryStore.getSendLedger().getBySource({
            sourceKind: 'autopilot', sourceId: `a08:${trigger.triggerId}`,
            sourceRevision: 1, actionKind: 'template',
          }) : undefined;
          return { state: 'sent' as const, intentId: intent?.id ?? null };
        }
        if (opportunity.state === 'drafted') {
          const draftId = `draft_proactive_${opportunity.id}`;
          const outcome = memoryStore.getDraftOutcome(draftId);
          if (outcome === 'sent') {
            const intent = memoryStore.getSendLedger().getBySource({
              sourceKind: 'draft', sourceId: draftId, sourceRevision: 1, actionKind: 'text',
            }) ?? memoryStore.getSendLedger().getBySource({
              sourceKind: 'draft', sourceId: draftId, sourceRevision: 1, actionKind: 'voice',
            });
            return { state: 'sent' as const, intentId: intent?.id ?? null };
          }
          return outcome === 'waiting'
            ? { state: 'draft_pending' as const }
            : { state: 'none' as const };
        }
        return { state: 'none' as const };
      },
      contactLocale: (jid) => {
        const chat = memoryStore.getChat(jid);
        return /\p{Script=Arabic}/u.test(`${chat?.name ?? ''} ${chat?.lastMessage ?? ''}`) ? 'ar' : 'en';
      },
      contactName: (jid) => memoryStore.getChat(jid)?.name?.trim() || null,
      // #461 agenda messages (public and internal waitlist offers): the
      // agenda plans text vs approved-template vs held from the Meta 24h
      // window; delivery rides the send ledger (FL-064) under deterministic
      // intent ids (FL-067), so tick retries can never double-send. Links
      // are absolutized only when the operator configures a public base URL.
      deliveryContext: (chatId) => ({
        transport: metaClient ? 'meta-cloud' : 'baileys',
        lastInboundAtMs: lastInboundAtMs(chatId),
      }),
      templateRegistry: (name, language) => ({
        record: memoryStore.getMetaTemplateStore().getTemplate(name, language),
        syncState: memoryStore.getMetaTemplateStore().getSyncState(),
      }),
      // #461 consent aliases: a public form's explicit consent binds the
      // entered phone in the identity directory, so never-messaged visitors
      // stop holding as recipient_identity_unbound. Meta-only: Baileys has
      // no directory and binds by chat id directly.
      consentAliases: recipientDirectory ? {
        bind: (input) => { recipientDirectory.bindConsentAlias({ brandId, ...input }); },
        list: () => recipientDirectory.listConsentAliases(brandId),
        revoke: (jid) => recipientDirectory.revokeConsentAlias({ brandId, jid, reason: 'owner_revoke' }),
      } : undefined,
      deliverAgendaMessage: async (message: AgendaOutboundMessage): Promise<AgendaDeliveryOutcome> => {
        const base = publicBookingBaseUrl();
        const absolutize = (value: string) =>
          base && message.linkPath ? value.replace(message.linkPath, `${base}${message.linkPath}`) : value;
        try {
          if (message.route === 'template' && message.template) {
            const sent = await sendIntents.sendTemplate({
              sourceKind: 'autopilot',
              sourceId: message.sourceId,
              sourceRevision: 1,
              actionKind: 'template',
              chatId: message.chatId,
              text: '',
              policyRevision: moderatorAgent.getPolicy().version,
              expiresAt: message.expiresAtMs,
              template: {
                name: message.template.name,
                languageCode: message.template.languageCode,
                ...(message.template.parameters.length
                  ? {
                    components: [{
                      type: 'body' as const,
                      parameters: message.template.parameters.map(text => ({ type: 'text' as const, text: absolutize(text) })),
                    }],
                  }
                  : {}),
              },
              templateEligibility: {
                consentRef: message.consentRef,
                optedInAtMs: message.optedInAtMs,
                sourceWorkflowId: AGENDA_TEMPLATE_WORKFLOW_ID,
                relevanceVerifiedAtMs: Date.now(),
                quietHours: { from: 0, to: 0, timeZone: 'UTC' },
              },
            });
            return agendaOutcomeFromIntent(sent.intent.state, sent.intent.id);
          }
          const sent = await sendIntents.sendText({
            sourceKind: 'autopilot',
            sourceId: message.sourceId,
            sourceRevision: 1,
            actionKind: 'text',
            chatId: message.chatId,
            text: absolutize(message.text),
            policyRevision: moderatorAgent.getPolicy().version,
            expiresAt: message.expiresAtMs,
          });
          return agendaOutcomeFromIntent(sent.intent.state, sent.intent.id);
        } catch (error) {
          if (error instanceof RecipientBindingChangedError) {
            return {
              state: 'held',
              holdReason: 'recipient_identity_unbound: this WhatsApp number has no contact identity yet; it binds when the visitor consents on a public form or messages the business once',
            };
          }
          throw error;
        }
      },
      onAgendaEvent: (event) => sse.broadcast('agenda_updated', {
        type: event.type, appointmentId: event.appointment.id,
        status: event.appointment.status, startMs: event.appointment.startMs,
        meetingState: event.appointment.meetingState, meetingUrl: event.appointment.meetingUrl,
      }),
    })
    : undefined;
  agendaRef.current = ownerAgenda;
  // #461 moderator booking lane: the agenda owns verified availability and
  // holds; the moderator detects intent and drives taps. Opt-out parity
  // reads the broadcast store, so an opted-out chat gets no booking offers.
  if (ownerAgenda) {
    moderatorAgent.setBookingLane({
      services: () => ownerAgenda.bookableServices(),
      offerSlots: (input) => ownerAgenda.offerBookingSlots(input),
      liveOffer: (chatId) => ownerAgenda.liveBookingOffer(chatId),
      claimSlot: (input) => ownerAgenda.claimBookingSlot(input),
      confirmHold: (input) => ownerAgenda.confirmBookingHold(input),
      releaseHold: (input) => ownerAgenda.releaseBookingHold(input),
      joinWaitlist: async (input) => ownerAgenda.joinBookingWaitlist(input),
      nextAppointment: (chatId) => ownerAgenda.nextAppointmentForChat(chatId),
      cancelAppointment: (input) => ownerAgenda.cancelBookingAppointment(input),
      isOptedOut: (chatId) => broadcastStore.isOptedOut(chatId),
    });
    // Owner-sent offers ride the ledger: native choices on Meta, the
    // numbered-text fallback on Baileys (sendOwnerInteractive is Meta-only).
    ownerAgenda.setBookingOfferDelivery(async (chatId, payload, offerId) => {
      try {
        const sent = await sendIntents.sendOwnerInteractive({ chatId, sourceId: `booking-offer:${offerId}`, payload });
        return sent.intent.state !== 'failed';
      } catch {
        const sent = await sendIntents.sendText({
          sourceKind: 'ui', sourceId: `booking-offer:${offerId}`, sourceRevision: 1,
          actionKind: 'text', chatId, text: renderInteractiveFallbackText(payload),
          policyRevision: moderatorAgent.getPolicy().version,
        });
        return sent.intent.state !== 'failed';
      }
    });
  }
  // #461: hold expiry, waitlist promotion, no-show marking and calendar
  // write-back retries run on a 60s tick instead of lazy on-access expiry.
  let agendaTickTimer: ReturnType<typeof setInterval> | undefined;
  if (ownerAgenda && options.autoConnect) {
    agendaTickTimer = setInterval(() => {
      void ownerAgenda.tick().catch((error) => {
        logEvent('warn', 'agenda_tick_failed', { error: describeError(error) });
      });
    }, 60_000);
    agendaTickTimer.unref();
  }

  agendaForTemplateVerify.current = ownerAgenda;

  const proactiveCoordinator = new ProactiveCoordinator({
    brandId: learningBrandId,
    store: proactiveIntelligenceStore,
    memoryStore,
    proposals: capabilities.proposals,
    salesPipeline: capabilities.salesPipeline,
    ordersStore: capabilities.salesOrders,
    agendaReservations: ownerAgenda,
    followups: capabilities.followups,
    // #461 unification: with the agenda live, its ledger owns WhatsApp
    // reservation reminders; the proactive sweep stands down for them.
    agendaOwnsWhatsAppReminders: ownerAgenda !== undefined,
    worldModel: jepaWorldModel,
    publishSse: (event, data) => sse.broadcast(event, data),
  });
  if (options.autoConnect) {
    proactiveCoordinator.startPeriodicSweep(5 * 60_000);
  }
  return { proactiveCoordinator, ownerAgenda, agendaTickTimer };
}
