import type { AgendaReservation } from '../agenda/reservations';
import {
  buildOwnerMorningBrief,
  formatOwnerMorningBriefText,
  selectPlaybookVariant,
  type OwnerMorningBrief,
} from '../ai/proactive-intelligence';
import type { JepaWorldModel } from '../ai/jepa-world-model';
import { commercialClaimGate } from '../domain/commercial-claims';
import type { MemoryStore } from '../domain/memory-store';
import type { ChatSummary } from '../domain/types';
import { describeError, logEvent } from '../observability/safe-log';
import type { SalesOrdersStore } from '../sales/orders-store';
import type { SalesPipelineStore } from '../sales/pipeline-store';
import type { ProposalStore } from '../sales/proposal-store';
import type { FollowUpStore } from './follow-ups';
import { detectProactiveOpportunities, rankOpportunities } from './proactive-detectors';
import type {
  BanditArmStats,
  CommitmentMetrics,
  CommitmentRecord,
  KnowledgeGapRecord,
  OpportunityKind,
  PlaybookConfig,
  PlaybookMode,
  ProactiveIntelligenceStore,
  ProactiveOpportunity,
  ProactiveOutcomeMetrics,
} from './proactive-intelligence-store';

export interface ProactiveOverview {
  brandId: string;
  generatedAt: number;
  opportunities: ProactiveOpportunity[];
  commitments: CommitmentRecord[];
  commitmentMetrics: CommitmentMetrics;
  outcomeMetrics: ProactiveOutcomeMetrics;
  playbooks: PlaybookConfig[];
  knowledgeGaps: KnowledgeGapRecord[];
  banditStats: BanditArmStats[];
  morningBrief: OwnerMorningBrief;
}

export interface SweepResult {
  detectedCount: number;
  draftedCount: number;
  scheduledCount: number;
  expiredCount: number;
}

const APPROVED_VARIANTS: Readonly<Record<OpportunityKind, readonly string[]>> = {
  proposal_unanswered: ['default', 'value_reminder', 'soft_check'],
  stalled_stage: ['default', 'next_step_nudge'],
  ghosting_risk: ['default', 'low_pressure_reopen'],
  reservation_upcoming: ['default', 'confirm_or_reschedule'],
  reservation_no_show: ['default', 'rebook_offer'],
  post_purchase: ['default', 'feedback_check'],
  commitment_due: ['default', 'promise_followup'],
};

export class ProactiveCoordinator {
  private sweepTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly deps: {
      brandId: string;
      store: ProactiveIntelligenceStore;
      memoryStore: Pick<MemoryStore, 'listChats' | 'getPendingDrafts' | 'saveDraft' | 'getChat'>;
      proposals?: Pick<ProposalStore, 'listProposals'>;
      salesPipeline?: Pick<SalesPipelineStore, 'listPipeline'>;
      ordersStore?: Pick<SalesOrdersStore, 'listOrders'>;
      agendaReservations?: {
        listUpcoming: (brand: string, fromMs: number, toMs: number, limit?: number) => AgendaReservation[];
        listNoShows: (brand: string, fromMs: number, toMs: number, limit?: number) => AgendaReservation[];
      };
      followups?: Pick<FollowUpStore, 'schedule' | 'isOptedOut'>;
      /** #461 unification: the agenda delivery ledger owns WhatsApp reservation reminders. */
      agendaOwnsWhatsAppReminders?: boolean;
      worldModel?: JepaWorldModel;
      isExcludedChat?: (chatId: string) => boolean;
      sendOwnerWhatsApp?: (text: string) => Promise<void>;
      publishSse?: (event: 'proactive_updated', data: unknown) => void;
    }
  ) {}

  startPeriodicSweep(intervalMs = 5 * 60_000): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      void this.runSweep().catch((err) => {
        logEvent('warn', 'proactive_sweep_failed', { error: describeError(err) });
      });
    }, intervalMs);
    this.sweepTimer.unref();
  }

  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  async runSweep(now = Date.now()): Promise<SweepResult> {
    const { brandId, store, memoryStore } = this.deps;
    const expiredCount = store.expireStaleOpportunities(now);

    const chats = memoryStore.listChats();
    const chatsById = new Map<string, ChatSummary>(chats.map((c) => [c.id, c]));
    const proposals = this.deps.proposals?.listProposals(brandId, 100) ?? [];
    const deals = this.deps.salesPipeline?.listPipeline(brandId, 200) ?? [];
    const orders = this.deps.ordersStore?.listOrders(brandId, { limit: 100 }) ?? [];
    const reservations: AgendaReservation[] =
      this.deps.agendaReservations?.listUpcoming(brandId, now, now + 24 * 60 * 60_000, 100) ?? [];
    const noShows: AgendaReservation[] =
      this.deps.agendaReservations?.listNoShows(brandId, now - 7 * 24 * 60 * 60_000, now, 100) ?? [];
    const commitments = store.listDueCommitments(brandId, now, 100);

    // #461 unification: reservation reminders are transactional sends the
    // agenda ledger schedules and the SendLedger delivers; detecting them
    // here too would double-remind. No-show reactivation stays proactive.
    const detected = detectProactiveOpportunities({
      brandId,
      now,
      proposals,
      deals,
      reservations: this.deps.agendaOwnsWhatsAppReminders ? [] : reservations,
      noShows,
      orders,
      commitments,
      chatsById,
      isExcludedChat: this.deps.isExcludedChat,
    });
    const candidates = this.deps.agendaOwnsWhatsAppReminders
      ? detected.filter(candidate => candidate.kind !== 'reservation_upcoming')
      : detected;

    for (const candidate of candidates) {
      const variantId = selectPlaybookVariant(store, brandId, candidate.kind, APPROVED_VARIANTS[candidate.kind]);
      store.upsertOpportunity({
        brandId,
        ...candidate,
        variantId,
        now,
      });
    }

    const allDetected = store.listOpportunities(brandId, { state: 'detected', limit: 100 });
    const ranked = rankOpportunities(store, brandId, allDetected, { now });

    let draftedCount = 0;
    let scheduledCount = 0;

    for (const opp of ranked) {
      if (this.deps.agendaOwnsWhatsAppReminders && opp.kind === 'reservation_upcoming') {
        // Pre-unification leftovers retire to the agenda ledger, which
        // backfills their send state instead of re-sending.
        store.transitionOpportunity(opp.id, 'dismissed', { outcomeReason: 'agenda_reminder_ledger' }, now);
        continue;
      }
      if (this.deps.followups?.isOptedOut(brandId, opp.contactId)) {
        store.transitionOpportunity(opp.id, 'opted_out', { outcomeReason: 'contact_opted_out' }, now);
        continue;
      }

      const mode = store.getPlaybookConfig(brandId, opp.kind).mode;
      if (mode === 'shadow') continue;

      // FL-062: any proactive message with commercial claims must be held in draft for owner review.
      const claimCheck = commercialClaimGate(opp.suggestedMessage, { amounts: [], percents: [] });
      const forceDraft = claimCheck.unverified.length > 0;

      if (mode === 'copilot' || forceDraft) {
        this.saveOpportunityDraft(opp, now, forceDraft);
        this.recordOutcome(opp, 'impression', now);
        draftedCount++;
        continue;
      }

      if (mode === 'autopilot' && this.deps.followups) {
        try {
          this.deps.followups.schedule({
            brandId,
            contactId: opp.contactId,
            reason: opp.reason,
            dueAt: opp.dueAt,
            sourceWorkflowId: opp.id,
          });
          store.transitionOpportunity(opp.id, 'sent', { outcomeReason: 'scheduled_autopilot' }, now);
          this.recordOutcome(opp, 'impression', now);
          scheduledCount++;
        } catch (err) {
          logEvent('warn', 'proactive_autopilot_schedule_skipped', {
            oppId: opp.id,
            error: describeError(err),
          });
        }
      }
    }

    if (candidates.length > 0 || draftedCount > 0 || scheduledCount > 0) {
      this.deps.publishSse?.('proactive_updated', {
        brandId,
        detectedCount: candidates.length,
        draftedCount,
        scheduledCount,
      });
    }

    return {
      detectedCount: candidates.length,
      draftedCount,
      scheduledCount,
      expiredCount,
    };
  }

  getOverview(now = Date.now()): ProactiveOverview {
    const { brandId, store, memoryStore } = this.deps;
    const opportunities = store.listOpportunities(brandId, { limit: 100 });
    const commitments = store.listOpenCommitments(brandId, { limit: 100 });
    const commitmentMetrics = store.getCommitmentMetrics(brandId, now);
    const outcomeMetrics = store.getOutcomeMetrics(brandId);
    const playbooks = store.listPlaybookConfigs(brandId);
    const knowledgeGaps = store.listKnowledgeGaps(brandId, 'open', 50);
    const banditStats = store.listBanditStats(brandId);
    const chats = memoryStore.listChats();
    const pendingDraftsCount = memoryStore.getPendingDrafts().length;

    const morningBrief = buildOwnerMorningBrief({
      brandId,
      now,
      opportunities,
      commitments,
      chats,
      pendingDraftsCount,
      knowledgeGaps,
      commitmentMetrics,
      outcomeMetrics,
    });

    return {
      brandId,
      generatedAt: now,
      opportunities,
      commitments,
      commitmentMetrics,
      outcomeMetrics,
      playbooks,
      knowledgeGaps,
      banditStats,
      morningBrief,
    };
  }

  private saveOpportunityDraft(opp: ProactiveOpportunity, now: number, forceDraft = false): void {
    const draftId = `draft_proactive_${opp.id}`;
    this.deps.memoryStore.saveDraft({
      id: draftId,
      chatId: opp.chatId,
      incomingMessageId: opp.sourceRef,
      incomingText: `[Proactive: ${opp.title}]`,
      proposedReply: opp.suggestedMessage,
      reasoning: `${opp.reason}${forceDraft ? ' [Claim gate: held as draft]' : ''}`,
      confidence: Math.min(0.95, Math.max(0.5, opp.priorityScore / 100)),
      createdAt: now,
      status: 'pending',
      intent: 'proactive_followup',
      gate: { action: 'draft', reason: 'proactive_draft', features: { deterministic: true } },
    });
    this.deps.store.transitionOpportunity(opp.id, 'drafted', { draftId }, now);
  }

  private recordOutcome(
    opp: ProactiveOpportunity,
    outcome: 'impression' | 'replied' | 'converted' | 'opted_out' | 'owner_rejected',
    now: number
  ): void {
    this.deps.store.recordArmOutcome({
      brandId: this.deps.brandId,
      kind: opp.kind,
      variantId: opp.variantId ?? 'default',
      outcome,
      now,
    });
  }

  actOnOpportunity(
    id: string,
    action: 'draft' | 'dismiss' | 'convert' | 'opt_out',
    now = Date.now()
  ): { ok: boolean; opportunity?: ProactiveOpportunity } {
    const { brandId, store } = this.deps;
    const opp = store.getOpportunity(id);
    if (!opp || opp.brandId !== brandId) return { ok: false };

    if (action === 'draft') {
      this.saveOpportunityDraft(opp, now);
    } else if (action === 'dismiss') {
      store.transitionOpportunity(opp.id, 'dismissed', { outcomeReason: 'owner_dismissed' }, now);
      this.recordOutcome(opp, 'owner_rejected', now);
    } else if (action === 'convert') {
      store.transitionOpportunity(opp.id, 'converted', { outcomeReason: 'owner_marked_converted' }, now);
      this.recordOutcome(opp, 'converted', now);
    } else if (action === 'opt_out') {
      store.transitionOpportunity(opp.id, 'opted_out', { outcomeReason: 'contact_opted_out' }, now);
      this.recordOutcome(opp, 'opted_out', now);
    }

    return { ok: true, opportunity: store.getOpportunity(id) ?? undefined };
  }

  setPlaybookMode(kind: OpportunityKind, mode: PlaybookMode, weeklyCap?: number): PlaybookConfig {
    return this.deps.store.setPlaybookConfig(this.deps.brandId, kind, mode, weeklyCap);
  }

  async sendMorningBrief(language: 'ar' | 'en' = 'ar'): Promise<{ sent: boolean; text: string }> {
    const overview = this.getOverview();
    const text = formatOwnerMorningBriefText(overview.morningBrief, language);
    if (!this.deps.sendOwnerWhatsApp) {
      return { sent: false, text };
    }
    await this.deps.sendOwnerWhatsApp(text);
    return { sent: true, text };
  }
}
