import type { AgendaReservation } from '../agenda/reservations';
import type { ChatSummary } from '../domain/types';
import type { SalesOrder, SalesDealState } from '../sales/types';
import type { SalesProposal } from '../sales/proposal-store';
import type { FollowUpTrigger } from './follow-ups';
import type { ProactiveEligibility } from './proactive-scheduler';
import type {
  CommitmentParty,
  CommitmentRecord,
  OpportunityKind,
  ProactiveIntelligenceStore,
  ProactiveOpportunity,
} from './proactive-intelligence-store';

export type OpportunityCandidate = Pick<
  ProactiveOpportunity,
  | 'kind'
  | 'chatId'
  | 'contactId'
  | 'sourceRef'
  | 'title'
  | 'reason'
  | 'suggestedMessage'
  | 'estimatedValue'
  | 'priorityScore'
  | 'dueAt'
  | 'expiresAt'
>;

export interface DetectionInputs {
  brandId: string;
  now: number;
  proposals?: SalesProposal[];
  deals?: SalesDealState[];
  reservations?: AgendaReservation[];
  noShows?: AgendaReservation[];
  orders?: SalesOrder[];
  commitments?: CommitmentRecord[];
  chatsById?: Map<string, ChatSummary>;
  isExcludedChat?: (chatId: string) => boolean;
  proposalStaleMs?: number;
  stalledStageMs?: number;
  ghostingIdleMs?: number;
  reservationLeadMs?: number;
  postPurchaseDelayMs?: number;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

const AGENT_COMMITMENT_PATTERNS =
  /(?:هبعت|هأرسل|هرسل|هشوفلك|هأكد|هجهز|هتواصل|هرد\s*عليك|هنبعت|هنرد|i['’]?ll\s+(?:send|check|follow|get\s+back|share)|we['’]?ll\s+(?:send|check|follow|confirm))/iu;
const CUSTOMER_COMMITMENT_PATTERNS =
  /(?:هفكر|بفكر|هستشير|هسأل|هرد\s*عليك(?:م)?|هبعتلك(?:م)?\s*(?:المقاس|العنوان|البيانات|الصورة)|هشوف|let\s+me\s+(?:check|think|ask)|i['’]?ll\s+(?:get\s+back|send\s+you|confirm|decide))/iu;

/**
 * Classifies whether an extracted commitment was made by the agent/business or the customer.
 */
export function classifyCommitmentParty(description: string, isFromMe: boolean): CommitmentParty {
  if (isFromMe) return 'agent';
  if (CUSTOMER_COMMITMENT_PATTERNS.test(description)) return 'customer';
  if (AGENT_COMMITMENT_PATTERNS.test(description)) return 'agent';
  return 'customer';
}

/**
 * Infers a bounded due timestamp from Arabic/English temporal cues, defaulting to +24h.
 */
export function inferCommitmentDueAt(description: string, now = Date.now()): { dueAt: number; dueInferred: boolean } {
  const text = description.toLowerCase();
  if (/(?:دلوقتي|حالا|النهارده|اليوم|today|asap|right\s*now|tonight|بالليل)/iu.test(text)) {
    return { dueAt: now + 4 * HOUR_MS, dueInferred: false };
  }
  if (/(?:بكر[هةا]|غداً|غدا|غد|tomorrow)/iu.test(text)) {
    return { dueAt: now + DAY_MS, dueInferred: false };
  }
  if (/(?:بعد\s*بكره|بعد\s*غد|day\s+after\s+tomorrow|in\s+2\s+days)/iu.test(text)) {
    return { dueAt: now + 2 * DAY_MS, dueInferred: false };
  }
  if (/(?:الأسبوع\s*الجاي|الاسبوع\s*الجاي|next\s+week)/iu.test(text)) {
    return { dueAt: now + 7 * DAY_MS, dueInferred: false };
  }
  if (/(?:بعد\s*ساعة|in\s+an?\s+hour)/iu.test(text)) {
    return { dueAt: now + HOUR_MS, dueInferred: false };
  }
  return { dueAt: now + DAY_MS, dueInferred: true };
}

function isDirectCustomerChat(chatId: string, isExcluded?: (chatId: string) => boolean): boolean {
  if (!chatId || chatId.endsWith('@g.us') || chatId === 'status@broadcast') return false;
  if (isExcluded?.(chatId)) return false;
  return true;
}

function chatLastInboundAt(chat: ChatSummary | undefined): number {
  return chat?.lastTimestamp ?? 0;
}

function isArabicChat(chat: ChatSummary | undefined): boolean {
  const text = `${chat?.name ?? ''} ${chat?.lastMessage ?? ''}`;
  return /\p{Script=Arabic}/u.test(text);
}

/**
 * Pure detectors reading only from trusted internal stores (never raw prompt text).
 */
export function detectProactiveOpportunities(input: DetectionInputs): OpportunityCandidate[] {
  const {
    now,
    proposals = [],
    deals = [],
    reservations = [],
    noShows = [],
    orders = [],
    commitments = [],
    chatsById = new Map<string, ChatSummary>(),
    isExcludedChat,
    proposalStaleMs = 24 * HOUR_MS,
    stalledStageMs = 48 * HOUR_MS,
    ghostingIdleMs = 12 * HOUR_MS,
    reservationLeadMs = 24 * HOUR_MS,
    postPurchaseDelayMs = 3 * DAY_MS,
  } = input;

  const candidates: OpportunityCandidate[] = [];

  // 1. Proposal sent but unanswered past SLA
  for (const p of proposals) {
    if (p.status !== 'sent' || !isDirectCustomerChat(p.chatId, isExcludedChat)) continue;
    const chat = chatsById.get(p.chatId);
    const lastActivity = Math.max(p.updatedAt, chatLastInboundAt(chat));
    if (now - lastActivity < proposalStaleMs) continue;
    if (p.validUntil && p.validUntil < now) continue;

    const ar = isArabicChat(chat);
    candidates.push({
      kind: 'proposal_unanswered',
      chatId: p.chatId,
      contactId: p.chatId,
      sourceRef: `proposal:${p.id}`,
      title: ar ? `متابعة عرض السعر #${p.number}` : `Follow up on proposal #${p.number}`,
      reason: `Proposal #${p.number} has had no customer reply for ${Math.round((now - lastActivity) / HOUR_MS)}h`,
      suggestedMessage: ar
        ? `أهلاً بك، حبيت أتأكد إن عرض السعر رقم ${p.number} وصلك واضح. لو عندك أي استفسار أو حابب نعدل فيه حاجة، أنا موجود.`
        : `Hi there, just checking in to see if you had any questions about proposal #${p.number}. Happy to adjust anything if needed.`,
      estimatedValue: p.totalCents > 0 ? p.totalCents / 100 : 100,
      priorityScore: 85,
      dueAt: now,
      expiresAt: p.validUntil ?? now + 7 * DAY_MS,
    });
  }

  // 2. Stalled active sales stage & 3. Ghosting risk
  for (const deal of deals) {
    if (!isDirectCustomerChat(deal.chatId, isExcludedChat)) continue;
    if (deal.stage === 'post_sale' || deal.stage === 'lost') continue;

    const chat = chatsById.get(deal.chatId);
    const idleMs = now - deal.lastUpdatedAt;
    const stageAgeMs = now - deal.stageEnteredAt;
    const ar = isArabicChat(chat);
    const value = (deal.valueCents ?? deal.quotedTotalCents ?? 10000) / 100;

    if (deal.detectedSignals.includes('ghosting_risk') && idleMs >= ghostingIdleMs && idleMs < 14 * DAY_MS) {
      candidates.push({
        kind: 'ghosting_risk',
        chatId: deal.chatId,
        contactId: deal.chatId,
        sourceRef: `ghost:${deal.stage}:${Math.floor(deal.lastUpdatedAt / DAY_MS)}`,
        title: ar ? `عميل معرض للتوقف (${deal.stage})` : `Ghosting risk in ${deal.stage}`,
        reason: `Customer showed ghosting_risk signal and has been idle for ${Math.round(idleMs / HOUR_MS)}h`,
        suggestedMessage: ar
          ? 'أهلاً بك، حبيت أطمن لو لسه مهتم أو لو فيه أي نقطة تحب نوضحها بخصوص طلبك.'
          : 'Hi! Just wanted to check in and see if you are still interested or have any questions I can clarify.',
        estimatedValue: value,
        priorityScore: 78 + Math.min(20, deal.intentScore / 5),
        dueAt: now,
        expiresAt: now + 5 * DAY_MS,
      });
      continue;
    }

    if (stageAgeMs >= stalledStageMs && idleMs >= stalledStageMs && stageAgeMs < 21 * DAY_MS) {
      candidates.push({
        kind: 'stalled_stage',
        chatId: deal.chatId,
        contactId: deal.chatId,
        sourceRef: `stalled:${deal.stage}:${Math.floor(deal.stageEnteredAt / DAY_MS)}`,
        title: ar ? `صفقة متوقفة في مرحلة ${deal.stage}` : `Stalled deal in ${deal.stage}`,
        reason: `Deal stayed in ${deal.stage} for ${Math.round(stageAgeMs / HOUR_MS)}h without progress`,
        suggestedMessage: ar
          ? 'أهلاً بك، حابب أتابع معاك لو محتاج أي مساعدة عشان نكمل الخطوة الجاية.'
          : 'Hi! Checking in to see if you need anything from our side to move forward with the next step.',
        estimatedValue: value,
        priorityScore: 68 + Math.min(20, deal.intentScore / 5),
        dueAt: now,
        expiresAt: now + 5 * DAY_MS,
      });
    }
  }

  // 4. Upcoming confirmed reservations
  for (const r of reservations) {
    if (r.status !== 'confirmed') continue;
    const chatId = r.contactId;
    if (!isDirectCustomerChat(chatId, isExcludedChat)) continue;
    const untilStart = r.startMs - now;
    if (untilStart <= 0 || untilStart > reservationLeadMs) continue;

    const chat = chatsById.get(chatId);
    const ar = isArabicChat(chat);
    const hoursAway = Math.max(1, Math.round(untilStart / HOUR_MS));
    candidates.push({
      kind: 'reservation_upcoming',
      chatId,
      contactId: chatId,
      sourceRef: `res:${r.id}`,
      title: ar ? `تذكير بموعد قريب (خلال ${hoursAway} س)` : `Upcoming reservation reminder (${hoursAway}h)`,
      reason: `Confirmed reservation starts in ${hoursAway}h`,
      suggestedMessage: (ar
        ? `تذكير لطيف بموعدك المؤكد معنا خلال ${hoursAway} ساعة. لو حابب تأكد أو تعدل الموعد بلغنا.`
        : `Friendly reminder about your confirmed appointment in ${hoursAway} hours. Let us know if you need any changes.`)
        + (r.meetingState === 'created' && r.meetingUrl
          ? (ar ? `\nرابط الاجتماع: ${r.meetingUrl}` : `\nJoin link: ${r.meetingUrl}`)
          : ''),
      estimatedValue: 150,
      priorityScore: 92,
      dueAt: now,
      expiresAt: r.startMs,
    });
  }

  // 4b. No-show reactivation (#461): a missed appointment is an at-risk signal
  // with a concrete, low-pressure next step — offer a new slot.
  for (const r of noShows) {
    if (r.status !== 'no_show') continue;
    const chatId = r.contactId;
    if (!isDirectCustomerChat(chatId, isExcludedChat)) continue;
    const sinceOutcome = now - (r.outcomeAtMs ?? r.endMs);
    if (sinceOutcome < 0 || sinceOutcome > 7 * DAY_MS) continue;

    const chat = chatsById.get(chatId);
    const ar = isArabicChat(chat);
    candidates.push({
      kind: 'reservation_no_show',
      chatId,
      contactId: chatId,
      sourceRef: `noshow:${r.id}`,
      title: ar ? 'إعادة جدولة بعد عدم الحضور' : 'Rebook after a missed appointment',
      reason: `Confirmed reservation ended as no_show ${Math.round(sinceOutcome / HOUR_MS)}h ago`,
      suggestedMessage: ar
        ? 'أهلاً بك، لاحظنا إن موعدك فاتنا النهارده. لو حابب نعيد جدولة الموعد في وقت يناسبك، بلغنا واحنا نرتب لك أقرب وقت متاح.'
        : 'Hi there, we missed you at your appointment today. If you would like to rebook, let us know and we will arrange the nearest available slot.',
      estimatedValue: 150,
      priorityScore: 88,
      dueAt: now,
      expiresAt: now + 7 * DAY_MS,
    });
  }

  // 5. Post-purchase check-in
  for (const order of orders) {
    if (order.parked || !order.chatId || order.status !== 'fulfilled') continue;
    if (!isDirectCustomerChat(order.chatId, isExcludedChat)) continue;
    const sinceUpdate = now - order.updatedAt;
    if (sinceUpdate < postPurchaseDelayMs || sinceUpdate > 14 * DAY_MS) continue;

    const chat = chatsById.get(order.chatId);
    const ar = isArabicChat(chat);
    candidates.push({
      kind: 'post_purchase',
      chatId: order.chatId,
      contactId: order.chatId,
      sourceRef: `order:${order.id}`,
      title: ar ? `متابعة ما بعد التسليم (#${order.externalId})` : `Post-delivery check-in (#${order.externalId})`,
      reason: `Order #${order.externalId} fulfilled ${Math.round(sinceUpdate / DAY_MS)}d ago`,
      suggestedMessage: ar
        ? `أهلاً بك، نتمنى تكون تجربتك مع طلبك #${order.externalId} ممتازة! لو احتجت أي مساعدة احنا تحت أمرك.`
        : `Hi! Hope you are enjoying your order #${order.externalId}. Let us know if there is anything we can help with!`,
      estimatedValue: Math.max(50, order.totalCents / 100),
      priorityScore: 60,
      dueAt: now,
      expiresAt: now + 7 * DAY_MS,
    });
  }

  // 6. Due commitments (agent or customer open loops)
  for (const c of commitments) {
    if (c.status !== 'open' || c.dueAt > now) continue;
    if (!isDirectCustomerChat(c.chatId, isExcludedChat)) continue;
    const chat = chatsById.get(c.chatId);
    const ar = isArabicChat(chat);
    const isAgentPromise = c.party === 'agent';
    candidates.push({
      kind: 'commitment_due',
      chatId: c.chatId,
      contactId: c.contactId,
      sourceRef: `cmt:${c.id}`,
      title: isAgentPromise
        ? ar
          ? `وعد مستحق من الفريق: ${c.description.slice(0, 60)}`
          : `Due agent promise: ${c.description.slice(0, 60)}`
        : ar
          ? `متابعة وعد العميل: ${c.description.slice(0, 60)}`
          : `Customer follow-up due: ${c.description.slice(0, 60)}`,
      reason: `${c.party} commitment due since ${new Date(c.dueAt).toISOString()}`,
      suggestedMessage: isAgentPromise
        ? ar
          ? `أهلاً بك، بخصوص "${c.description}" اللي اتفقنا عليه — حبيت أتابع معاك بالتفاصيل.`
          : `Hi! Following up on "${c.description}" as promised.`
        : ar
          ? `أهلاً بك، حبيت أتابع معاك بخصوص "${c.description}" لو بقى عندك وقت.`
          : `Hi! Just checking back in regarding "${c.description}" whenever you have a moment.`,
      estimatedValue: 120,
      priorityScore: isAgentPromise ? 95 : 74,
      dueAt: c.dueAt,
      expiresAt: now + 7 * DAY_MS,
    });
  }

  return candidates;
}

/**
 * Deterministic 10% holdout assignment per contact so we can measure true incremental lift.
 */
export function isHoldoutContact(contactId: string, holdoutPct = 10): boolean {
  if (holdoutPct <= 0) return false;
  let hash = 0;
  for (let i = 0; i < contactId.length; i++) {
    hash = (hash * 31 + contactId.charCodeAt(i)) >>> 0;
  }
  return hash % 100 < holdoutPct;
}

/**
 * Next-Best-Action ranker: scores opportunities by expected value * response probability - annoyance cost,
 * filtering out contacts that exceed their weekly outreach frequency cap.
 */
export function rankOpportunities(
  store: ProactiveIntelligenceStore,
  brandId: string,
  opportunities: ProactiveOpportunity[],
  options: { now?: number; holdoutPct?: number } = {}
): ProactiveOpportunity[] {
  const now = options.now ?? Date.now();
  const holdoutPct = options.holdoutPct ?? 10;
  const stats = store.listBanditStats(brandId);
  const statsByKind = new Map<OpportunityKind, { alpha: number; beta: number }>();
  for (const s of stats) {
    const prev = statsByKind.get(s.kind) ?? { alpha: 0, beta: 0 };
    statsByKind.set(s.kind, { alpha: prev.alpha + s.alpha, beta: prev.beta + s.beta });
  }

  return opportunities
    .filter((opp) => {
      if (opp.state !== 'detected' || opp.expiresAt < now) return false;
      if (isHoldoutContact(opp.contactId, holdoutPct)) return false;
      const cfg = store.getPlaybookConfig(brandId, opp.kind);
      const recentCount = store.countRecentOutreach(brandId, opp.contactId, 7 * DAY_MS, now);
      return recentCount < cfg.weeklyCap;
    })
    .map((opp) => {
      const arm = statsByKind.get(opp.kind);
      const responseProb = arm ? arm.alpha / (arm.alpha + arm.beta) : 0.45;
      const recentCount = store.countRecentOutreach(brandId, opp.contactId, 7 * DAY_MS, now);
      const annoyanceCost = recentCount * 25;
      const computedScore = Math.round(opp.priorityScore * 0.6 + opp.estimatedValue * responseProb * 0.2 - annoyanceCost);
      return { opp, computedScore };
    })
    .toSorted((a, b) => b.computedScore - a.computedScore || a.opp.dueAt - b.opp.dueAt)
    .map((entry) => entry.opp);
}

/**
 * Default live eligibility provider for ProactiveEngagementScheduler.
 * Fail-closed: verifies opt-in, quiet hours, Meta template approval, and live relevance in OpportunityLedger.
 */
export function createDefaultProactiveEligibility(deps: {
  brandId: string;
  intelligenceStore: ProactiveIntelligenceStore;
  getContactMeta: (contactId: string) => {
    contactJid?: string;
    optedInAtMs?: number;
    templateApproved?: boolean;
    templateName?: string;
    languageCode?: string;
    timeZone?: string;
    quietHours?: { from: number; to: number };
  } | null;
}): (trigger: FollowUpTrigger, now: number) => Promise<ProactiveEligibility> {
  return async (trigger: FollowUpTrigger, now: number): Promise<ProactiveEligibility> => {
    const meta = deps.getContactMeta(trigger.contactId);
    const quietHours = meta?.quietHours ?? { from: 22, to: 9 };
    const timeZone = meta?.timeZone ?? 'Africa/Cairo';

    if (!meta || !meta.contactJid || !meta.optedInAtMs || !meta.templateApproved || !meta.templateName) {
      return {
        now,
        channel: 'meta-cloud',
        optIn: false,
        templateApproved: false,
        timeZone,
        quietHours,
        contactJid: meta?.contactJid ?? '',
        optedInAtMs: meta?.optedInAtMs ?? 0,
      };
    }

    const opp = deps.intelligenceStore.getOpportunity(trigger.sourceWorkflowId);
    const stillRelevant = opp !== null && opp.brandId === deps.brandId && (opp.state === 'detected' || opp.state === 'drafted') && opp.expiresAt >= now;

    return {
      now,
      channel: 'meta-cloud',
      optIn: true,
      templateApproved: true,
      timeZone,
      quietHours,
      contactJid: meta.contactJid,
      optedInAtMs: meta.optedInAtMs,
      template: {
        name: meta.templateName,
        languageCode: meta.languageCode ?? 'ar',
      },
      relevance: {
        relevant: stillRelevant,
        sourceWorkflowId: trigger.sourceWorkflowId,
        verifiedAtMs: now,
        expiresAtMs: opp?.expiresAt ?? now + 6 * HOUR_MS,
      },
    };
  };
}
