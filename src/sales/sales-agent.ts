import { isRecord } from '../mcp/records';
import type { GeminiClient } from '../ai/gemini-client';
import {
  officialGroundingTexts,
  renderGroundingBlock,
  renderKnowledgeIndex,
  resolveGroundingPlan,
  runGroundingConsult,
  type GroundingConsultLedger,
  type GroundingKnowledgeDeps
} from '../domain/knowledge-grounding';
import type { KnowledgeMode } from '../domain/types';
import type { FollowUpStore } from '../agent/follow-ups';
import type { AgentDecision, AgentMode, ChatMessage, ContactStage } from '../domain/types';
import type { SalesCatalogStore } from './catalog-store';
import type { SalesPipelineStore } from './pipeline-store';
import { claimEvidenceFromTexts, extractCommercialClaims, verifyCommercialClaims, type ClaimEvidence } from '../domain/commercial-claims';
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

function buildCatalogContext(items: CatalogItem[], offer?: BundleOfferCalculation): string {
  if (!items.length) {
    return 'الكتالوج فارغ حالياً — لا تخترع أي أسعار أو منتجات غير موجودة.';
  }
  const lines = items.map((item) => {
    const anchor = item.anchorPriceCents
      ? ` (بدلاً من ${formatPrice(item.anchorPriceCents, item.currency)})`
      : '';
    const benefits = item.benefits.length ? ` | المميزات: ${item.benefits.join('، ')}` : '';
    return `- [${item.sku}] ${item.name} | السعر: ${formatPrice(item.priceCents, item.currency)}${anchor} | المتاح: ${item.stockCount}${benefits}`;
  });
  if (offer && offer.skus.length > 0) {
    lines.push(
      `عرض محسوب رسمياً (${offer.skus.join(' + ')}): الإجمالي قبل الخصم ${formatPrice(offer.subtotalCents, offer.currency)}، خصم مطبق ${offer.appliedDiscountPct}%، الصافي النهائي ${formatPrice(offer.finalTotalCents, offer.currency)} (توفير ${formatPrice(offer.savingsFromAnchorCents, offer.currency)}).`
    );
  }
  return lines.join('\n');
}

/** #318: the only prices and discount a sales reply may state this turn. */
function offerEvidence(items: CatalogItem[], offer?: BundleOfferCalculation): ClaimEvidence {
  const amounts = items.flatMap((item) => [item.priceCents, item.anchorPriceCents ?? item.priceCents]
    .map((cents) => ({ value: cents / 100, currency: item.currency })));
  if (offer) {
    for (const cents of [offer.subtotalCents, offer.anchorTotalCents, offer.discountCents, offer.finalTotalCents, offer.savingsFromAnchorCents]) {
      amounts.push({ value: cents / 100, currency: offer.currency });
    }
  }
  return { amounts, percents: offer && offer.appliedDiscountPct > 0 ? [offer.appliedDiscountPct] : [] };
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

export interface SalesGroundingSettings {
  knowledgeMode?: KnowledgeMode;
  consultBeforeReply?: boolean;
}

export class SalesAgent {
  private groundingSettingsProvider?: () => SalesGroundingSettings;

  constructor(
    private readonly deps: {
      model: Pick<GeminiClient, 'generateContent'>;
      catalog: SalesCatalogStore;
      pipeline: SalesPipelineStore;
      knowledge?: GroundingKnowledgeDeps;
      groundingLedger?: GroundingConsultLedger;
      groundingSettings?: () => SalesGroundingSettings;
      followups?: Pick<FollowUpStore, 'schedule' | 'isOptedOut'>;
      resolveFollowUpContact?: SalesFollowUpContactResolver;
    }
  ) {
    this.groundingSettingsProvider = deps.groundingSettings;
  }

  /** #455: the owner's grounding settings live on the moderator persona; wired after construction. */
  setGroundingSettingsProvider(provider: () => SalesGroundingSettings): void {
    this.groundingSettingsProvider = provider;
  }

  getConfig(brandId: string): SalesPlaybookConfig {
    return this.deps.pipeline.getConfig(brandId);
  }

  shouldHandleTurn(brandId: string, chatId: string, text: string): boolean {
    const config = this.deps.pipeline.getConfig(brandId);
    if (!config.enabled) return false;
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
    const matchedItems = this.deps.catalog.searchItems(brandId, text, 5);
    const catalogItems = matchedItems.length ? matchedItems : this.deps.catalog.listItems(brandId, 5);

    const candidateSkus =
      existingDeal?.recommendedSkus.length
        ? existingDeal.recommendedSkus
        : catalogItems.slice(0, 2).map((item) => item.sku);

    const offer = candidateSkus.length
      ? this.deps.catalog.computeBundleOffer(
          brandId,
          candidateSkus,
          analysis.requestedDiscountPct,
          config.maxDiscountPct
        )
      : undefined;

    // #455: the same grounding plan and renderer as the moderator path. Sales turns are
    // substantive by construction (shouldHandleTurn gated them), and the sales model has
    // no tool loop, so direct-read keeps the index and adds a search consult beside it.
    const groundingSettings = this.groundingSettingsProvider?.() ?? {};
    let groundingSources: ReturnType<NonNullable<GroundingKnowledgeDeps['listSources']>> | undefined;
    if (this.deps.knowledge?.listSources) {
      try {
        groundingSources = this.deps.knowledge.listSources(brandId);
      } catch {
        groundingSources = undefined;
      }
    }
    const groundingPlan = resolveGroundingPlan({
      knowledgeMode: groundingSettings.knowledgeMode,
      consultBeforeReply: groundingSettings.consultBeforeReply,
      retrievalWarranted: true,
      knowledgeAvailable: this.deps.knowledge !== undefined,
      sourceCount: groundingSources?.length,
      toolsAvailable: false
    });
    const groundingConsult = groundingPlan.consultFirst && this.deps.knowledge
      ? await runGroundingConsult(this.deps.knowledge, { brandId, question: text })
      : undefined;
    if (groundingConsult && !dryRun) {
      this.deps.groundingLedger?.record({
        brandId,
        chatId: message.chatId,
        mode: groundingPlan.mode,
        state: groundingConsult.state,
        hitCount: groundingConsult.evidence.length,
        topScore: groundingConsult.topScore,
        overflow: groundingConsult.overflow,
        intentClass: `sales_${analysis.recommendedStage}`
      });
    }
    const brandEvidenceText = !this.deps.knowledge
      ? 'لا توجد معلومات إضافية من قاعدة المعرفة.'
      : [
          groundingPlan.injectIndex && groundingSources ? renderKnowledgeIndex(groundingSources).text : '',
          groundingConsult ? renderGroundingBlock(groundingConsult) : ''
        ].filter(Boolean).join('\n\n');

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

    const userPrompt = [
      `رسالة العميل الحالية: "${text}"`,
      recentHistory ? `ملخص المحادثة السابقة:\n${recentHistory}` : '',
      `الكتالوج والأسعار الرسمية:\n${buildCatalogContext(catalogItems, offer)}`,
      brandEvidenceText ? `حقائق البراند:\n${brandEvidenceText}` : ''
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
    // #455: official BrandBrain evidence joins the computed offer as canonical claim
    // backing (a delivery fee stated in an official document verifies like a catalog price).
    const catalogEvidence = offerEvidence([...catalogItems, ...offerItems], offer);
    const groundingEvidence = claimEvidenceFromTexts(officialGroundingTexts(groundingConsult?.evidence ?? []));
    const unverifiedClaims = verifyCommercialClaims(
      extractCommercialClaims(replyText),
      {
        amounts: [...catalogEvidence.amounts, ...groundingEvidence.amounts],
        percents: [...catalogEvidence.percents, ...groundingEvidence.percents]
      }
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

    return {
      decision: {
        action: finalAction,
        intent: `sales_${nextStage}`,
        replyText,
        reasoning: [
          `SalesAgent [${analysis.tactic}] signals=[${analysis.signals.join(',')}] score=${nextScore}`,
          ...(groundingConsult ? [`[Grounding: ${groundingConsult.state} · ${groundingConsult.evidence.length} hit(s)${groundingConsult.topScore !== null ? ` · top ${groundingConsult.topScore.toFixed(2)}` : ''}${groundingConsult.overflow ? ' · overflow' : ''}]`] : []),
          ...holdReasons.map((reason) => `[Claim gate: ${reason}]`),
          ...(followUpSkipped ? [`[Follow-up not scheduled: ${followUpSkipped}]`] : []),
        ].join(' '),
        ...(groundingConsult ? {
          grounding: {
            mode: groundingPlan.mode,
            state: groundingConsult.state,
            hitCount: groundingConsult.evidence.length,
            topScore: groundingConsult.topScore,
            overflow: groundingConsult.overflow,
            consultFirst: groundingPlan.consultFirst,
            ...(groundingPlan.fallbackReason ? { fallbackReason: groundingPlan.fallbackReason } : {})
          }
        } : {}),
        confidence: 0.9,
        simulatedDelayMs: 1200,
        contactStage: CONTACT_STAGE_MAP[nextStage]
      },
      shouldSendImmediately: finalAction === 'reply' && agentMode === 'autopilot',
      deal,
      analysis,
      offer
    };
  }
}
