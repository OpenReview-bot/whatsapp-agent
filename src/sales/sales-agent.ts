import { isRecord } from '../mcp/records';
import type { GeminiClient } from '../ai/gemini-client';
import type { BrandKnowledgeStore } from '../agent/brand-knowledge';
import type { FollowUpStore } from '../agent/follow-ups';
import type { AgentDecision, AgentMode, ChatMessage, ContactStage, MediaAttachment } from '../domain/types';
import type { SalesCatalogStore } from './catalog-store';
import { catalogItemStaleness } from './catalog-feed';
import type { SalesOrdersStore } from './orders-store';
import type { SalesPipelineStore } from './pipeline-store';
import { detectOrderStatusIntent, orderStatusReply } from './store-webhooks';
import { extractCommercialClaims, verifyCommercialClaims, type ClaimEvidence } from '../domain/commercial-claims';
import { analyzeSalesSignals } from './signal-detector';
import { proactiveDeliveryOff, scheduleSalesFollowUp, type SalesFollowUpContactResolver } from './follow-up-routing';
import { describeError, logEvent } from '../observability/safe-log';
import {
  isSalesStage,
  type BundleOfferCalculation,
  type CatalogItem,
  type PersuasionTactic,
  type SalesDealState,
  type SalesPlaybookConfig,
  type SalesStage,
  type SignalAnalysis
} from './types';

export interface SalesTurnResult {
  decision: AgentDecision;
  shouldSendImmediately: boolean;
  deal: SalesDealState;
  analysis: SignalAnalysis;
  offer?: BundleOfferCalculation;
  /** #464: cover photos / voice presentations attached to a reply decision. */
  mediaAttachments?: MediaAttachment[];
}

const TACTIC_PLAYBOOK: Record<PersuasionTactic, string> = {
  spin_discovery:
    'استخدم أسلوب الاكتشاف الذكي (SPIN): افهم احتياج العميل أو المشكلة اللي بيحلها قبل ما ترمي السعر، واسأل سؤال واحد محدد يفتح الحوار.',
  value_stack_anchor:
    'استخدم تكديس القيمة وتثبيت السعر (Value-Stack & Anchoring): اذكر الفايدة والنتيجة الملموسة والسعر الأصلي/البديل قبل عرض السعر الفعلي، واربط القيمة باحتياجه.',
  feel_felt_found_reframe:
    'عالج الاعتراض بأسلوب (Feel-Felt-Found): اتعاطف مع وجهة نظره الأول ("فاهمك تماماً...")، شارك تجربة عملاء تانيين، ووضح القيمة أو قدّم باقة بديلة مناسبة لميزانيته من الكتالوج.',
  risk_reversal_guarantee:
    'اعكس المخاطرة (Risk Reversal): ركز على الضمان، سياسة الاسترجاع/الاستبدال، وتجربة العملاء الحقيقية لطمأنة العميل.',
  assumptive_choice_close:
    'اقفل البيعة بثقة ولطف (Assumptive Alternative-Choice Close): قدّم اختيارين واضحين للتنفيذ ("تحب نبدأ بالباقة الأساسية ولا الشاملة؟" أو "نبعتلك على نفس العنوان؟") بدل سؤال مفتوح.',
  soft_followup_seed:
    'لو العميل محتاج وقت يفكر، احترم وقته وسيب قيمة صغيرة أو ميزة حصرية، وحدد ميعاد متابعة لطيف بدون إلحاح.'
};

const CONTACT_STAGE_MAP: Record<SalesStage, ContactStage> = {
  discovery: 'lead',
  value_framing: 'qualified',
  objection_handling: 'negotiation',
  closing: 'negotiation',
  post_sale: 'customer',
  lost: 'archived'
};

function formatPrice(cents: number, currency: string): string {
  const major = (cents / 100).toFixed(cents % 100 === 0 ? 0 : 2);
  return `${major} ${currency}`;
}

function buildCatalogContext(items: CatalogItem[], offer?: BundleOfferCalculation, now: number = Date.now()): string {
  if (!items.length) {
    return 'الكتالوج فارغ حالياً — لا تخترع أي أسعار أو منتجات غير موجودة.';
  }
  const lines = items.map((item) => {
    const anchor = item.anchorPriceCents
      ? ` (بدلاً من ${formatPrice(item.anchorPriceCents, item.currency)})`
      : '';
    const benefits = item.benefits.length ? ` | المميزات: ${item.benefits.join('، ')}` : '';
    // #464: synced truth carries its own caveats — out-of-stock stops quoting,
    // stale syncs ask for confirmation wording, photos/presentations ride along.
    const availability = item.stockCount > 0
      ? `المتاح: ${item.stockCount}`
      : 'غير متاح حالياً (نفد من المخزون) — لا تعرضه للبيع ولا تذكر سعره كعرض';
    const stale = catalogItemStaleness(item, now).stale
      ? ' | تنبيه: آخر مزامنة للسعر قديمة — قول للعميل إن السعر هيتأكد قبل التنفيذ'
      : '';
    const photo = item.imageUrls?.[0] ? ` | صورة المنتج: ${item.imageUrls[0]}` : '';
    const presentation = item.presentationText ? ` | تقديم صوتي معتمد: ${item.presentationText}` : '';
    return `- [${item.sku}] ${item.name} | السعر: ${formatPrice(item.priceCents, item.currency)}${anchor} | ${availability}${benefits}${photo}${presentation}${stale}`;
  });
  if (offer && offer.skus.length > 0) {
    lines.push(
      `عرض محسوب رسمياً (${offer.skus.join(' + ')}): الإجمالي قبل الخصم ${formatPrice(offer.subtotalCents, offer.currency)}، خصم مطبق ${offer.appliedDiscountPct}%، الصافي النهائي ${formatPrice(offer.finalTotalCents, offer.currency)} (توفير ${formatPrice(offer.savingsFromAnchorCents, offer.currency)}).`
    );
  }
  return lines.join('\n');
}

/**
 * #318: the only prices and discount a sales reply may state this turn.
 * #464: a price stops being evidence when its sync is stale or the item is
 * out of stock — a reply quoting it is held for the owner instead of sent.
 */
function offerEvidence(items: CatalogItem[], offer?: BundleOfferCalculation, now: number = Date.now()): ClaimEvidence {
  const quotable = items.filter((item) => item.stockCount > 0 && !catalogItemStaleness(item, now).stale);
  const amounts = quotable.flatMap((item) => [item.priceCents, item.anchorPriceCents ?? item.priceCents]
    .map((cents) => ({ value: cents / 100, currency: item.currency })));
  const offerQuotable = offer && offer.outOfStockSkus.length === 0 &&
    offer.skus.every((sku) => quotable.some((item) => item.sku === sku));
  if (offer && offerQuotable) {
    for (const cents of [offer.subtotalCents, offer.anchorTotalCents, offer.discountCents, offer.finalTotalCents, offer.savingsFromAnchorCents]) {
      amounts.push({ value: cents / 100, currency: offer.currency });
    }
  }
  return { amounts, percents: offer && offerQuotable && offer.appliedDiscountPct > 0 ? [offer.appliedDiscountPct] : [] };
}

/** #464: cover photos + the first owner-approved voice presentation for the recommended items. */
function buildMediaAttachments(items: CatalogItem[]): MediaAttachment[] {
  const attachments: MediaAttachment[] = [];
  for (const item of items.slice(0, 3)) {
    const cover = item.imageUrls?.[0];
    if (cover && item.stockCount > 0) {
      attachments.push({ kind: 'image', url: cover, caption: `${item.name} — ${formatPrice(item.priceCents, item.currency)}`, sku: item.sku });
    }
  }
  const presented = items.find((item) => item.presentationText && item.stockCount > 0);
  if (presented?.presentationText) {
    attachments.push({ kind: 'voice_presentation', text: presented.presentationText, sku: presented.sku });
  }
  return attachments;
}

function parseLlmSalesJson(raw: string): {
  replyText?: string;
  nextStage?: SalesStage;
  recommendedSkus?: string[];
  appliedDiscountPct?: number;
  needsHumanApproval?: boolean;
  followUpInHours?: number;
  nextBestAction?: string;
} | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (!isRecord(parsed)) return null;
    return {
      replyText: typeof parsed.replyText === 'string' ? parsed.replyText.trim() : undefined,
      nextStage: isSalesStage(parsed.nextStage) ? parsed.nextStage : undefined,
      recommendedSkus: Array.isArray(parsed.recommendedSkus)
        ? parsed.recommendedSkus.filter((x): x is string => typeof x === 'string')
        : undefined,
      appliedDiscountPct: typeof parsed.appliedDiscountPct === 'number' ? parsed.appliedDiscountPct : undefined,
      needsHumanApproval: typeof parsed.needsHumanApproval === 'boolean' ? parsed.needsHumanApproval : undefined,
      followUpInHours: typeof parsed.followUpInHours === 'number' ? parsed.followUpInHours : undefined,
      nextBestAction: typeof parsed.nextBestAction === 'string' ? parsed.nextBestAction.trim() : undefined
    };
  } catch {
    return null;
  }
}

export class SalesAgent {
  constructor(
    private readonly deps: {
      model: Pick<GeminiClient, 'generateContent'>;
      catalog: SalesCatalogStore;
      pipeline: SalesPipelineStore;
      /** #464: store orders, for deterministic order-status answers. */
      orders?: Pick<SalesOrdersStore, 'latestOrderForChat'>;
      knowledge?: Pick<BrandKnowledgeStore, 'retrieve'>;
      followups?: Pick<FollowUpStore, 'schedule' | 'isOptedOut'>;
      resolveFollowUpContact?: SalesFollowUpContactResolver;
    }
  ) {}

  getConfig(brandId: string): SalesPlaybookConfig {
    return this.deps.pipeline.getConfig(brandId);
  }

  shouldHandleTurn(brandId: string, chatId: string, text: string): boolean {
    const config = this.deps.pipeline.getConfig(brandId);
    if (!config.enabled) return false;
    // #464: a post-sale customer asking about their store order belongs here
    // even though the deal already closed.
    if (this.deps.orders && detectOrderStatusIntent(text) && this.deps.orders.latestOrderForChat(brandId, chatId)) {
      return true;
    }
    const analysis = analyzeSalesSignals(text);
    if (analysis.isSalesRelevant) return true;
    const activeDeal = this.deps.pipeline.getDeal(brandId, chatId);
    return Boolean(activeDeal && activeDeal.stage !== 'post_sale' && activeDeal.stage !== 'lost');
  }

  async handleTurn(input: {
    brandId: string;
    message: ChatMessage;
    agentMode?: AgentMode;
    recentHistory?: string;
    dryRun?: boolean;
  }): Promise<SalesTurnResult> {
    const { brandId, message, agentMode = 'autopilot', recentHistory = '', dryRun = false } = input;
    const config = this.deps.pipeline.getConfig(brandId);
    const existingDeal = this.deps.pipeline.getDeal(brandId, message.chatId);
    const currentStage: SalesStage = existingDeal?.stage ?? 'discovery';
    const text = message.text || message.transcription || '';

    const analysis = analyzeSalesSignals(text, currentStage);

    // #464: order-status questions are answered from sales_orders by code,
    // never by the model — a store order's state is a fact, not a generation.
    if (this.deps.orders && detectOrderStatusIntent(text)) {
      const order = this.deps.orders.latestOrderForChat(brandId, message.chatId);
      if (order) {
        const replyText = orderStatusReply(order, config.dialect);
        const finalAction: AgentDecision['action'] =
          agentMode === 'human' ? 'ignore' : agentMode === 'copilot' ? 'draft' : 'reply';
        const dealInput = {
          brandId,
          chatId: message.chatId,
          stage: (['paid', 'fulfilled', 'shipped', 'delivered'].includes(order.status) ? 'post_sale' : currentStage) as SalesStage,
          intentScore: existingDeal?.intentScore ?? 90,
          detectedSignals: existingDeal?.detectedSignals ?? [],
          activeObjection: existingDeal?.activeObjection,
          recommendedSkus: existingDeal?.recommendedSkus ?? [],
          quotedTotalCents: existingDeal?.quotedTotalCents ?? order.totalCents,
          discountAppliedPct: existingDeal?.discountAppliedPct ?? 0,
          nextBestAction: `Store order ${order.externalId} is ${order.status} — post-sale care`
        };
        const deal: SalesDealState = dryRun
          ? { ...dealInput, turnCount: (existingDeal?.turnCount ?? 0) + 1, lastUpdatedAt: Date.now() }
          : this.deps.pipeline.upsertDeal(dealInput);
        return {
          decision: {
            action: finalAction,
            intent: 'sales_order_status',
            replyText,
            reasoning: `Order status answered deterministically from sales_orders (${order.provider}:${order.externalId}=${order.status})`,
            confidence: 1,
            simulatedDelayMs: 600,
            contactStage: CONTACT_STAGE_MAP[deal.stage]
          },
          shouldSendImmediately: finalAction === 'reply' && agentMode === 'autopilot',
          deal,
          analysis
        };
      }
    }

    const matchedItems = this.deps.catalog.searchItems(brandId, text, 5);
    const catalogItems = matchedItems.length ? matchedItems : this.deps.catalog.listItems(brandId, 5);

    // #464: out-of-stock rows never enter a computed offer as quotable candidates.
    const candidateSkus =
      existingDeal?.recommendedSkus.length
        ? existingDeal.recommendedSkus
        : catalogItems.filter((item) => item.stockCount > 0).slice(0, 2).map((item) => item.sku);

    const offer = candidateSkus.length
      ? this.deps.catalog.computeBundleOffer(
          brandId,
          candidateSkus,
          analysis.requestedDiscountPct,
          config.maxDiscountPct
        )
      : undefined;

    const brandKnowledge = this.deps.knowledge
      ? await this.deps.knowledge.retrieve({ brandId, question: text, limit: 3 }).catch(() => null)
      : null;

    const brandEvidenceText = brandKnowledge?.evidence.length
      ? brandKnowledge.evidence.map((f) => `- ${f.text}`).join('\n')
      : 'لا توجد معلومات إضافية من قاعدة المعرفة.';

    const systemInstruction = [
      `أنت وكيل مبيعات استشاري محترف (Consultative Closer) لبراند "${brandId}".`,
      `الأسلوب المطلوب: ${config.personaStyle} | اللهجة: ${config.dialect}.`,
      `القيمة الأساسية للبراند: ${config.valueProposition}`,
      `الضمان: ${config.guaranteeStatement}`,
      `المرحلة الحالية للصفقة: ${analysis.recommendedStage} | التكتيك البيعي: ${TACTIC_PLAYBOOK[analysis.tactic]}`,
      `قواعد صارمة (لا تكسرها أبداً):`,
      `1. ممنوع اختراع أي منتج أو سعر أو خصم غير موجود في الكتالوج الرسمي بالأسفل.`,
      `2. الحد الأقصى للخصم المسموح بدون موافقة المدير هو ${config.maxDiscountPct}%. لو العميل طلب خصم أكبر، اشرح القيمة أو اعرض الحد المسموح فقط.`,
      `3. اكتب بأسلوب طبيعي مباشر يناسب واتساب (بدون رغي أو مقدمات روبوتية، والتزم بسياسة الإفصاح دون ادعاء زائف بأنك بشر إذا سُئلت صراحة).`,
      `4. أرجع JSON فقط بهذا الشكل: {"replyText":"...","nextStage":"discovery|value_framing|objection_handling|closing|post_sale|lost","recommendedSkus":["..."],"appliedDiscountPct":0,"needsHumanApproval":false,"followUpInHours":0,"nextBestAction":"..."}`
    ].join('\n');

    const orderNote = this.deps.orders && detectOrderStatusIntent(text)
      ? 'العميل سأل عن حالة طلب، لكن لا يوجد طلب متجر مسجل لهذا العميل — لا تخترع حالة طلب، واطلب منه رقم الطلب أو وضّح أنك هتتحقق.'
      : '';
    const userPrompt = [
      `رسالة العميل الحالية: "${text}"`,
      recentHistory ? `ملخص المحادثة السابقة:\n${recentHistory}` : '',
      orderNote,
      `الكتالوج والأسعار الرسمية:\n${buildCatalogContext(catalogItems, offer)}`,
      `حقائق البراند:\n${brandEvidenceText}`
    ]
      .filter(Boolean)
      .join('\n\n');

    let replyText = '';
    let parsed: ReturnType<typeof parseLlmSalesJson> = null;
    let unparseable = false;
    try {
      const response = await this.deps.model.generateContent(
        [{ role: 'user', parts: [{ text: userPrompt }] }],
        {
          model: 'gemini-3.8-flash',
          temperature: 0.45,
          maxOutputTokens: 700,
          systemInstruction
        }
      );
      parsed = parseLlmSalesJson(response.text?.trim() ?? '');
      replyText = parsed?.replyText ?? '';
      unparseable = !replyText;
    } catch {
      replyText = 'أهلاً بك! يسعدني أساعدك تختار الأنسب لاحتياجك. ممكن تقولي إيه أكتر حاجة بتدور عليها حالياً؟';
    }

    const baseScore = existingDeal?.intentScore ?? 35;
    const nextScore = Math.max(0, Math.min(100, baseScore + analysis.intentDelta));
    const appliedDiscount = Math.min(
      config.maxDiscountPct,
      Math.max(0, Math.round(parsed?.appliedDiscountPct ?? offer?.appliedDiscountPct ?? 0))
    );
    const requiresApproval =
      Boolean(parsed?.needsHumanApproval) ||
      Boolean(offer?.requiresApproval) ||
      Boolean(offer && offer.finalTotalCents >= config.requireApprovalAboveCents && analysis.recommendedStage === 'closing');

    const offerItems = (offer?.skus ?? []).map((sku) => this.deps.catalog.getItem(brandId, sku))
      .filter((item): item is CatalogItem => item !== undefined);
    const unverifiedClaims = verifyCommercialClaims(
      extractCommercialClaims(replyText),
      offerEvidence([...catalogItems, ...offerItems], offer)
    );
    const holdForOwner = requiresApproval || unparseable || unverifiedClaims.length > 0;
    const finalAction: AgentDecision['action'] =
      agentMode === 'human' ? 'ignore' : agentMode === 'copilot' || holdForOwner ? 'draft' : 'reply';
    const holdReasons = [
      unparseable ? 'model output was not the reply JSON, nothing was sent' : '',
      unverifiedClaims.length ? `not in the computed offer: ${unverifiedClaims.map((claim) => claim.text).join(', ')}` : '',
    ].filter(Boolean);

    const nextStage = parsed?.nextStage ?? analysis.recommendedStage;
    const recommendedSkus = parsed?.recommendedSkus?.length ? parsed.recommendedSkus : candidateSkus;

    const dealInput = {
      brandId,
      chatId: message.chatId,
      stage: nextStage,
      intentScore: nextScore,
      detectedSignals: [...new Set([...(existingDeal?.detectedSignals ?? []), ...analysis.signals])],
      activeObjection: analysis.objection ?? existingDeal?.activeObjection,
      recommendedSkus,
      quotedTotalCents: offer?.finalTotalCents ?? existingDeal?.quotedTotalCents,
      discountAppliedPct: appliedDiscount,
      nextBestAction: parsed?.nextBestAction || TACTIC_PLAYBOOK[analysis.tactic].slice(0, 120)
    };

    const deal: SalesDealState = dryRun
      ? { ...dealInput, turnCount: (existingDeal?.turnCount ?? 0) + 1, lastUpdatedAt: Date.now() }
      : this.deps.pipeline.upsertDeal(dealInput);

    let followUpSkipped: string | undefined;
    if (
      !dryRun &&
      finalAction === 'reply' &&
      this.deps.followups &&
      (analysis.objection === 'need_to_think' || (parsed?.followUpInHours ?? 0) > 0)
    ) {
      const hours = parsed?.followUpInHours && parsed.followUpInHours > 0
        ? Math.min(168, parsed.followUpInHours)
        : config.autoFollowUpHours;
      try {
        const followUp = scheduleSalesFollowUp({
          followups: this.deps.followups,
          resolveContact: this.deps.resolveFollowUpContact ?? proactiveDeliveryOff,
          followUpTemplate: config.followUpTemplate
        }, {
          brandId,
          chatId: message.chatId,
          reason: `متابعة عرض مبيعات (${nextStage})`,
          dueAt: Date.now() + Math.round(hours * 3_600_000),
          sourceWorkflowId: `sales:${message.chatId}:${message.id}`
        });
        if (!followUp.scheduled) {
          followUpSkipped = followUp.reason;
          logEvent('info', 'sales_followup_not_scheduled', { reason: followUp.reason });
        }
      } catch (error) {
        // The customer reply still goes out when the follow-up store fails.
        logEvent('error', 'sales_followup_failed', { error: describeError(error) });
        followUpSkipped = 'store_error';
      }
    }

    // #464: recommendations carry their cover photo (and an owner-approved
    // voice presentation when one exists) — only on a reply that will send.
    const recommendedItems = recommendedSkus
      .map((sku) => this.deps.catalog.getItem(brandId, sku))
      .filter((item): item is CatalogItem => item !== undefined);
    const mediaAttachments = finalAction === 'reply' ? buildMediaAttachments(recommendedItems) : [];

    return {
      decision: {
        action: finalAction,
        intent: `sales_${nextStage}`,
        replyText,
        reasoning: [
          `SalesAgent [${analysis.tactic}] signals=[${analysis.signals.join(',')}] score=${nextScore}`,
          ...holdReasons.map((reason) => `[Claim gate: ${reason}]`),
          ...(followUpSkipped ? [`[Follow-up not scheduled: ${followUpSkipped}]`] : []),
        ].join(' '),
        confidence: 0.9,
        simulatedDelayMs: 1200,
        contactStage: CONTACT_STAGE_MAP[nextStage],
        ...(mediaAttachments.length ? { mediaAttachments } : {})
      },
      shouldSendImmediately: finalAction === 'reply' && agentMode === 'autopilot',
      deal,
      analysis,
      offer,
      ...(mediaAttachments.length ? { mediaAttachments } : {})
    };
  }
}
