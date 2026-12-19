export type MarketId = "EG" | "GCC";
export type Locale = "ar" | "en";
export type BuyoutMode = "single" | "agency";
export type TierId = "partnership" | "flexible" | "buyout";

export interface LocalizedText {
  ar: string;
  en: string;
}

export interface MarketConfig {
  id: MarketId;
  code: "EGP" | "SAR";
  label: LocalizedText;
  shortLabel: LocalizedText;
  currencySymbol: LocalizedText;
  usdToLocalRate: number;
  aedParityNote: LocalizedText | null;
  partnership: {
    setupFee: number;
    crossedOutSetupAnchor: number;
    monthlyRetainer: number;
    total12MonthCost: number;
    savingsVsFlexible: number;
  };
  flexible: {
    setupFee: number;
    monthlyRetainer: number;
    total12MonthCost: number;
  };
  buyout: {
    singleMin: number;
    singleMax: number;
    agencyMin: number;
  };
  vertexBonus: {
    usdAmount: number;
    localEquivalent: LocalizedText;
    pillHeadline: LocalizedText;
    marketingAnchor: LocalizedText;
    roiBadge: LocalizedText;
    legalFootnote: LocalizedText;
  };
}

export interface CalculatorInputs {
  teamSize: number;
  monthlyActiveContacts: number;
  monthlyAiReplies: number;
}

export interface CostBreakdownItem {
  id: "fable" | "wati" | "respondio" | "rasayel";
  name: string;
  isFable: boolean;
  annualLocal: number;
  monthlyLocal: number;
  annualUsd: number;
  breakdownNote: LocalizedText;
}

export interface RoiCalculationResult {
  market: MarketConfig;
  items: CostBreakdownItem[];
  fableAnnualLocal: number;
  fableInfraMonthlyUsd: number;
  cheapestSaas: CostBreakdownItem;
  highestSaas: CostBreakdownItem;
  averageSaasAnnualLocal: number;
  estimatedAnnualSavings: number;
  maxAnnualSavings: number;
  savingsPercentVsAvg: number;
}

export interface ComparisonRow {
  id: string;
  dimension: LocalizedText;
  fable: LocalizedText;
  fableHighlight: LocalizedText;
  wati: LocalizedText;
  respondio: LocalizedText;
  rasayel: LocalizedText;
  localBots: LocalizedText;
}

export interface FaqItem {
  id: string;
  question: LocalizedText;
  answer: LocalizedText;
  keyPoint: LocalizedText;
}

const DEFAULT_SALES_WHATSAPP_NUMBER = "201000000000";

export function resolveWhatsAppContactNumber(
  rawOverride?: string,
): string {
  const raw =
    rawOverride ??
    (typeof import.meta !== "undefined" && import.meta.env?.VITE_SALES_WHATSAPP_NUMBER
      ? String(import.meta.env.VITE_SALES_WHATSAPP_NUMBER)
      : "");
  const digits = raw.replace(/\D/g, "");
  return /^\d{8,15}$/.test(digits) ? digits : DEFAULT_SALES_WHATSAPP_NUMBER;
}

export const WHATSAPP_CONTACT_NUMBER = resolveWhatsAppContactNumber();

export const DEFAULT_CALCULATOR_INPUTS: CalculatorInputs = {
  teamSize: 5,
  monthlyActiveContacts: 3000,
  monthlyAiReplies: 10000,
};

export const CALCULATOR_BOUNDS = {
  teamSize: { min: 1, max: 25, step: 1 },
  monthlyActiveContacts: { min: 500, max: 20000, step: 500 },
  monthlyAiReplies: { min: 1000, max: 50000, step: 1000 },
} as const;

export const MARKETS: Record<MarketId, MarketConfig> = {
  EG: {
    id: "EG",
    code: "EGP",
    label: {
      ar: "مصر (ج.م)",
      en: "Egypt (EGP)",
    },
    shortLabel: {
      ar: "مصر",
      en: "Egypt",
    },
    currencySymbol: {
      ar: "ج.م",
      en: "EGP",
    },
    usdToLocalRate: 50,
    aedParityNote: null,
    partnership: {
      setupFee: 0,
      crossedOutSetupAnchor: 25000,
      monthlyRetainer: 6500,
      total12MonthCost: 78000,
      savingsVsFlexible: 7000,
    },
    flexible: {
      setupFee: 25000,
      monthlyRetainer: 5000,
      total12MonthCost: 85000,
    },
    buyout: {
      singleMin: 85000,
      singleMax: 120000,
      agencyMin: 200000,
    },
    vertexBonus: {
      usdAmount: 300,
      localEquivalent: {
        ar: "~15,000 ج.م",
        en: "~15,000 EGP",
      },
      pillHeadline: {
        ar: "بونص الإطلاق: تفعيل رصيد Google Vertex AI بقيمة اسمية تصل إلى $300 (~15,000 ج.م) للاستخدام المؤهل خلال 90 يوم طالما الرصيد متاح",
        en: "Launch Bonus: Guided activation of $300 (~15,000 EGP) Google Vertex AI credit (eligible usage, while credit remains valid, up to 90 days)",
      },
      marketingAnchor: {
        ar: "رصيد Google Vertex AI بقيمة اسمية تصل إلى $300 (~15,000 ج.م) للاستخدام المؤهل خلال 90 يوم طالما الرصيد متاح — منفصل عن رسوم الاشتراك وليس استرداداً لها.",
        en: "Up to $300 (~15,000 EGP) in Google Vertex AI credits for eligible usage for up to 90 days while credit remains valid — separate from subscription fees.",
      },
      roiBadge: {
        ar: "يشمل إعداد وتفعيل رصيد Google Vertex AI بقيمة اسمية تصل إلى $300 (~15,000 ج.م) للاستخدام المؤهل خلال 90 يوم طالما الرصيد متاح.",
        en: "Includes guided setup for $300 (~15,000 EGP) Vertex AI credits (eligible usage, while credit remains valid, up to 90 days).",
      },
      legalFootnote: {
        ar: "خاضع لشروط Google Cloud للحسابات الجديدة؛ الرصيد غير المستهلك لا يمثل وفراً نقدياً.",
        en: "Subject to Google Cloud eligibility terms for new billing accounts; unused credit does not produce savings.",
      },
    },
  },
  GCC: {
    id: "GCC",
    code: "SAR",
    label: {
      ar: "الخليج (ر.س)",
      en: "Gulf / GCC (SAR)",
    },
    shortLabel: {
      ar: "الخليج",
      en: "GCC",
    },
    currencySymbol: {
      ar: "ر.س",
      en: "SAR",
    },
    usdToLocalRate: 3.75,
    aedParityNote: {
      ar: "مكافئ تقريباً بالدرهم الإماراتي (1 ر.س ≈ 0.98 د.إ)",
      en: "Near 1:1 equivalent in UAE Dirhams (1 SAR ≈ 0.98 AED)",
    },
    partnership: {
      setupFee: 0,
      crossedOutSetupAnchor: 5000,
      monthlyRetainer: 1250,
      total12MonthCost: 15000,
      savingsVsFlexible: 2000,
    },
    flexible: {
      setupFee: 5000,
      monthlyRetainer: 1000,
      total12MonthCost: 17000,
    },
    buyout: {
      singleMin: 18000,
      singleMax: 25000,
      agencyMin: 45000,
    },
    vertexBonus: {
      usdAmount: 300,
      localEquivalent: {
        ar: "~1,125 ر.س",
        en: "~1,125 SAR",
      },
      pillHeadline: {
        ar: "بونص الإطلاق: تفعيل رصيد Google Vertex AI بقيمة اسمية تصل إلى $300 (~1,125 ر.س) للاستخدام المؤهل خلال 90 يوم طالما الرصيد متاح",
        en: "Launch Bonus: Guided activation of $300 (~1,125 SAR) Google Vertex AI credit (eligible usage, while credit remains valid, up to 90 days)",
      },
      marketingAnchor: {
        ar: "رصيد Google Vertex AI بقيمة اسمية تصل إلى $300 (~1,125 ر.س) للاستخدام المؤهل خلال 90 يوم طالما الرصيد متاح — منفصل عن رسوم الاشتراك.",
        en: "Up to $300 (~1,125 SAR) in Google Vertex AI credits for eligible usage for up to 90 days while credit remains valid — separate from subscription fees.",
      },
      roiBadge: {
        ar: "يشمل إعداد وتفعيل رصيد Google Vertex AI بقيمة اسمية تصل إلى $300 (~1,125 ر.س) للاستخدام المؤهل خلال 90 يوم طالما الرصيد متاح.",
        en: "Includes guided setup for $300 (~1,125 SAR) Vertex AI credits (eligible usage, while credit remains valid, up to 90 days).",
      },
      legalFootnote: {
        ar: "خاضع لشروط Google Cloud للحسابات الجديدة؛ الرصيد غير المستهلك لا يمثل وفراً نقدياً.",
        en: "Subject to Google Cloud eligibility terms for new billing accounts; unused credit does not produce savings.",
      },
    },
  },
};

export function formatCurrency(amount: number, market: MarketConfig, locale: Locale): string {
  const formattedNumber = new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 0,
  }).format(Math.round(amount));

  return locale === "ar"
    ? `${formattedNumber} ${market.currencySymbol.ar}`
    : `${formattedNumber} ${market.currencySymbol.en}`;
}

export function formatRange(
  minAmount: number,
  maxAmount: number,
  market: MarketConfig,
  locale: Locale,
): string {
  const minStr = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(minAmount);
  const maxStr = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(maxAmount);
  const symbol = market.currencySymbol[locale];
  return `${minStr} – ${maxStr} ${symbol}`;
}

export function formatPlusAmount(amount: number, market: MarketConfig, locale: Locale): string {
  const formatted = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(amount);
  const symbol = market.currencySymbol[locale];
  return `${formatted}+ ${symbol}`;
}

export function formatCount(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
}

/**
 * Computes transparent 12-month Total Cost of Ownership (TCO) for Fable vs major WhatsApp SaaS platforms.
 *
 * Competitor pricing models:
 * - Wati: Base Pro/Business ($99/mo for 5 seats; $299/mo above 5,000 MAC) + $59/mo per extra seat above 5
 *   (midpoint of $39-$89) + AI Copilot overage ($0.018/reply above 250/mo) + ~25% Meta outbound markup
 *   (estimated on 25% of MAC receiving paid outbound utility/marketing templates at $0.04 base * 25% markup).
 * - Respond.io: Growth ($159/mo, 1,000 MAC) or Advanced ($279/mo above 1,000 MAC, 3,000 MAC included)
 *   + $14 per 100 extra contacts (midpoint of $12-$15) + $24/seat above 10 seats + AI credit packs ($0.012/reply above 1,000/mo).
 * - Rasayel: $30/seat/mo (min 5 seats = $150/mo base) scaling linearly + AI automation add-on ($0.01/reply above 2,000/mo).
 * - Fable (whatsapp-agent): Tier 1 Retainer (6,500 EGP/mo or 1,250 SAR/mo) + transparent pass-through infra
 *   ($10/mo VPS for 96 MiB idle Docker footprint + Gemini Flash API ~$0.0004/reply).
 */
export function calculateRoi(inputs: CalculatorInputs, marketId: MarketId): RoiCalculationResult {
  const market = MARKETS[marketId];
  const rate = market.usdToLocalRate;

  const teamSize = Math.min(
    CALCULATOR_BOUNDS.teamSize.max,
    Math.max(CALCULATOR_BOUNDS.teamSize.min, Math.round(inputs.teamSize)),
  );
  const mac = Math.min(
    CALCULATOR_BOUNDS.monthlyActiveContacts.max,
    Math.max(CALCULATOR_BOUNDS.monthlyActiveContacts.min, Math.round(inputs.monthlyActiveContacts)),
  );
  const aiReplies = Math.min(
    CALCULATOR_BOUNDS.monthlyAiReplies.max,
    Math.max(CALCULATOR_BOUNDS.monthlyAiReplies.min, Math.round(inputs.monthlyAiReplies)),
  );

  // 1. Wati: Pro/Business base ($99/mo up to 2,500 MAC; $299/mo above) + $59/seat above 5
  //    + AI Copilot credits ($0.02/reply above 250/mo) + ~35% Meta outbound markup on MENA marketing/utility traffic
  const watiBaseUsd = mac > 2500 ? 299 : 99;
  const watiExtraSeats = Math.max(0, teamSize - 5);
  const watiSeatFeeUsd = watiExtraSeats * 59;
  const watiAiOverageUsd = Math.max(0, aiReplies - 250) * 0.02;
  const watiMetaMarkupUsd = mac * 1.5 * 0.065 * 0.35;
  const watiMonthlyUsd = watiBaseUsd + watiSeatFeeUsd + watiAiOverageUsd + watiMetaMarkupUsd;
  const watiAnnualUsd = watiMonthlyUsd * 12;
  const watiAnnualLocal = Math.round(watiAnnualUsd * rate);

  // 2. Respond.io: Growth ($159/mo) or Advanced ($279/mo) with 1,000 MAC included
  //    + $14 per 100 extra MAC + $24/seat above 10 + AI credit packs ($0.015/reply above 1,000/mo)
  const respondIsAdvanced = mac > 1000 || teamSize > 5;
  const respondBaseUsd = respondIsAdvanced ? 279 : 159;
  const respondIncludedMac = 1000;
  const respondExtraMacBlocks = Math.ceil(Math.max(0, mac - respondIncludedMac) / 100);
  const respondMacOverageUsd = respondExtraMacBlocks * 14;
  const respondExtraSeatUsd = Math.max(0, teamSize - 10) * 24;
  const respondAiPacksUsd = Math.max(0, aiReplies - 1000) * 0.015;
  const respondMonthlyUsd =
    respondBaseUsd + respondMacOverageUsd + respondExtraSeatUsd + respondAiPacksUsd;
  const respondAnnualUsd = respondMonthlyUsd * 12;
  const respondAnnualLocal = Math.round(respondAnnualUsd * rate);

  // 3. Rasayel: $30/seat (min 5 seats = $150/mo) + AI automation add-on ($0.018/reply above 1,000/mo) + volume tier
  const rasayelBillableSeats = Math.max(5, teamSize);
  const rasayelSeatUsd = rasayelBillableSeats * 30;
  const rasayelAiOverageUsd = Math.max(0, aiReplies - 1000) * 0.018;
  const rasayelMacTierUsd = mac > 5000 ? 120 : mac > 2000 ? 60 : 0;
  const rasayelMonthlyUsd = rasayelSeatUsd + rasayelAiOverageUsd + rasayelMacTierUsd;
  const rasayelAnnualUsd = rasayelMonthlyUsd * 12;
  const rasayelAnnualLocal = Math.round(rasayelAnnualUsd * rate);

  // 4. Fable (whatsapp-agent) — Tier 1 Partnership + Direct Infra Pass-Through
  const fableVpsMonthlyUsd = 10;
  const fableGeminiMonthlyUsd = Number((aiReplies * 0.0004).toFixed(2));
  const fableInfraMonthlyUsd = Number((fableVpsMonthlyUsd + fableGeminiMonthlyUsd).toFixed(2));
  const fableInfraAnnualLocal = Math.round(fableInfraMonthlyUsd * 12 * rate);
  const fableAnnualLocal = market.partnership.total12MonthCost + fableInfraAnnualLocal;
  const fableAnnualUsd = Math.round(fableAnnualLocal / rate);

  const saasItems: CostBreakdownItem[] = [
    {
      id: "wati",
      name: "Wati",
      isFable: false,
      annualLocal: watiAnnualLocal,
      monthlyLocal: Math.round(watiAnnualLocal / 12),
      annualUsd: Math.round(watiAnnualUsd),
      breakdownNote: {
        ar: `الباقة الأساسية + ${watiExtraSeats > 0 ? `${watiExtraSeats} مقاعد إضافية + ` : ""}رصيد AI + هامش ميتا التقديري`,
        en: `Base tier + ${watiExtraSeats > 0 ? `${watiExtraSeats} extra seats + ` : ""}AI credits + est. Meta markup`,
      },
    },
    {
      id: "respondio",
      name: "Respond.io",
      isFable: false,
      annualLocal: respondAnnualLocal,
      monthlyLocal: Math.round(respondAnnualLocal / 12),
      annualUsd: Math.round(respondAnnualUsd),
      breakdownNote: {
        ar: `باقة ${respondIsAdvanced ? "Advanced" : "Growth"} + تجاوز جهات الاتصال النشطة (MAC) + حزم AI`,
        en: `${respondIsAdvanced ? "Advanced" : "Growth"} tier + MAC overages + AI credit packs`,
      },
    },
    {
      id: "rasayel",
      name: "Rasayel",
      isFable: false,
      annualLocal: rasayelAnnualLocal,
      monthlyLocal: Math.round(rasayelAnnualLocal / 12),
      annualUsd: Math.round(rasayelAnnualUsd),
      breakdownNote: {
        ar: `${rasayelBillableSeats} مقاعد × $30/شهر + إضافات الأتمتة والذكاء الاصطناعي`,
        en: `${rasayelBillableSeats} seats × $30/mo + AI automation volume add-ons`,
      },
    },
  ];

  const fableItem: CostBreakdownItem = {
    id: "fable",
    name: "Fable (whatsapp-agent)",
    isFable: true,
    annualLocal: fableAnnualLocal,
    monthlyLocal: Math.round(fableAnnualLocal / 12),
    annualUsd: fableAnnualUsd,
    breakdownNote: {
      ar: `باقة الشراكة (تملك بعد 12 شهراً) + ~$${Math.round(fableInfraMonthlyUsd)}/شهر VPS و Gemini API مباشرة`,
      en: `Partnership Plan (own after 12 mo) + ~$${Math.round(fableInfraMonthlyUsd)}/mo direct VPS & Gemini API`,
    },
  };

  const sortedSaas = saasItems.toSorted((a, b) => a.annualLocal - b.annualLocal);
  const cheapestSaas = sortedSaas[0] ?? fableItem;
  const highestSaas = sortedSaas[sortedSaas.length - 1] ?? fableItem;
  const averageSaasAnnualLocal = Math.round(
    saasItems.reduce((sum, item) => sum + item.annualLocal, 0) / saasItems.length,
  );

  const estimatedAnnualSavings = Math.max(0, averageSaasAnnualLocal - fableAnnualLocal);
  const maxAnnualSavings = Math.max(0, highestSaas.annualLocal - fableAnnualLocal);
  const savingsPercentVsAvg =
    averageSaasAnnualLocal > 0
      ? Math.max(0, Math.round((estimatedAnnualSavings / averageSaasAnnualLocal) * 100))
      : 0;

  return {
    market,
    items: [fableItem, ...saasItems.toSorted((a, b) => b.annualLocal - a.annualLocal)],
    fableAnnualLocal,
    fableInfraMonthlyUsd,
    cheapestSaas,
    highestSaas,
    averageSaasAnnualLocal,
    estimatedAnnualSavings,
    maxAnnualSavings,
    savingsPercentVsAvg,
  };
}

export const COMPARISON_ROWS: ComparisonRow[] = [
  {
    id: "data-privacy",
    dimension: {
      ar: "البيانات والخصوصية",
      en: "Data & Privacy",
    },
    fable: {
      ar: "التطبيق وقاعدة البيانات مستضافين عندك (SQLite WAL / PostgreSQL)؛ معالجة الـ AI وتفريغ الصوت تتم عبر Google Gemini API",
      en: "Customer-hosted app & DB (SQLite WAL / PostgreSQL); AI turns & voice transcription processed externally via Google Gemini API",
    },
    fableHighlight: {
      ar: "ملكية كاملة على خادمك",
      en: "Full ownership on your server",
    },
    wati: {
      ar: "سحابة المورد (تقييد بيانات)",
      en: "Vendor Cloud Lock-in",
    },
    respondio: {
      ar: "سحابة المورد (تقييد بيانات)",
      en: "Vendor Cloud Lock-in",
    },
    rasayel: {
      ar: "سحابة المورد (تقييد بيانات)",
      en: "Vendor Cloud Lock-in",
    },
    localBots: {
      ar: "سحابة مشتركة",
      en: "Shared Cloud",
    },
  },
  {
    id: "per-seat-fees",
    dimension: {
      ar: "رسوم المقاعد (الموظفين)",
      en: "Per-Seat Fees",
    },
    fable: {
      ar: "غير محدود ($0 لكل موظف)",
      en: "Unlimited ($0/seat)",
    },
    fableHighlight: {
      ar: "صفر ضريبة توسّع الفريق",
      en: "Zero team-growth tax",
    },
    wati: {
      ar: "$39 – $89 لكل موظف إضافي",
      en: "$39 – $89 per extra agent",
    },
    respondio: {
      ar: "محدود بالباقة + رسوم إضافية",
      en: "Tier-gated + extra seat fees",
    },
    rasayel: {
      ar: "$30 لكل موظف (بحد أدنى 5)",
      en: "$30/seat (5-seat min)",
    },
    localBots: {
      ar: "عدد مقاعد محدود",
      en: "Limited seats",
    },
  },
  {
    id: "contact-limits",
    dimension: {
      ar: "حدود جهات الاتصال النشطة (MAC)",
      en: "Contact Limits (MAC)",
    },
    fable: {
      ar: "غير محدود",
      en: "Unlimited",
    },
    fableHighlight: {
      ar: "لا غرامات على نمو العملاء",
      en: "No overage penalties",
    },
    wati: {
      ar: "شرائح صارمة + رسوم تجاوز",
      en: "Strict tiers + overage fees",
    },
    respondio: {
      ar: "$12–$15 لكل 100 عميل إضافي",
      en: "$12–$15 per 100 extra MAC",
    },
    rasayel: {
      ar: "مقيّد حسب الباقة",
      en: "Plan-capped limits",
    },
    localBots: {
      ar: "سقف شهري ثابت",
      en: "Capped",
    },
  },
  {
    id: "meta-markup",
    dimension: {
      ar: "هامش ربح على Meta API",
      en: "Meta API Markup",
    },
    fable: {
      ar: "0% (اتصال مباشر)",
      en: "0% (Direct)",
    },
    fableHighlight: {
      ar: "فاتورة ميتا مباشرة بدون وسيط",
      en: "Direct Meta billing, zero BSP tax",
    },
    wati: {
      ar: "حتى 20% – 60% هامش إضافي",
      en: "Up to 20%–60% markup",
    },
    respondio: {
      ar: "رسوم منصة + باقات رسائل",
      en: "Platform tier + channel fees",
    },
    rasayel: {
      ar: "هامش متغير على الحملات",
      en: "Variable campaign markup",
    },
    localBots: {
      ar: "متغير / غير شفاف",
      en: "Variable",
    },
  },
  {
    id: "voice-dialects",
    dimension: {
      ar: "الرسائل الصوتية (PTT) واللهجات",
      en: "Voice Notes (PTT) & Dialects",
    },
    fable: {
      ar: "تفريغ صوتي وارد + توليد ردود صوتية PTT (مصري، خليجي، شامي، فصحى)",
      en: "Native inbound transcription + outbound PTT voice synthesis (Egyptian, Gulf, Levantine, MSA)",
    },
    fableHighlight: {
      ar: "دعم أصيل للهجات العربية",
      en: "Native Arabic dialect engine",
    },
    wati: {
      ar: "أساسي أو غير مدعوم",
      en: "Basic or unsupported",
    },
    respondio: {
      ar: "أساسي أو عبر إضافات خارجية",
      en: "Basic / third-party only",
    },
    rasayel: {
      ar: "أساسي أو غير مدعوم",
      en: "Basic or unsupported",
    },
    localBots: {
      ar: "نصي فقط",
      en: "Text-only",
    },
  },
  {
    id: "human-oversight",
    dimension: {
      ar: "الإشراف البشري والرقابة",
      en: "Human Oversight",
    },
    fable: {
      ar: "وضع Copilot (مسودات AI + درجة ثقة + أثر الاستنتاج + اعتماد بنقرة)",
      en: "Copilot Mode (AI drafts + confidence score + reasoning trace + 1-click approve)",
    },
    fableHighlight: {
      ar: "رقابة كاملة قبل الإرسال",
      en: "Full pre-send auditability",
    },
    wati: {
      ar: "تحويل أساسي للموظف",
      en: "Basic handoff",
    },
    respondio: {
      ar: "تحويل أساسي للموظف",
      en: "Basic handoff",
    },
    rasayel: {
      ar: "تحويل أساسي للموظف",
      en: "Basic handoff",
    },
    localBots: {
      ar: "تدخل يدوي كامل",
      en: "Manual takeover",
    },
  },
  {
    id: "extensibility",
    dimension: {
      ar: "القابلية للتوسع والتكامل",
      en: "Extensibility",
    },
    fable: {
      ar: "139 أداة MCP، ويب هوك، Google Sheets، وسيناريوهات مخصصة",
      en: "139 MCP Tools, Webhooks, Google Sheets, Custom Playbooks",
    },
    fableHighlight: {
      ar: "معمارية مفتوحة للأتمتة",
      en: "Open agentic architecture",
    },
    wati: {
      ar: "منظومة مغلقة",
      en: "Closed ecosystem",
    },
    respondio: {
      ar: "تكاملات مقيدة بالباقات العليا",
      en: "Closed / enterprise-gated",
    },
    rasayel: {
      ar: "منظومة مغلقة",
      en: "Closed ecosystem",
    },
    localBots: {
      ar: "بدون API أو محدود جداً",
      en: "No API / Limited",
    },
  },
  {
    id: "footprint",
    dimension: {
      ar: "استهلاك الموارد والخادم",
      en: "Resource Footprint",
    },
    fable: {
      ar: "~96 MiB رام في الخمول (Baileys بدون متصفح / Meta Cloud)",
      en: "~96 MiB idle RAM (Browserless Baileys / Meta Cloud)",
    },
    fableHighlight: {
      ar: "يعمل على VPS بـ $5–$10/شهر",
      en: "Runs on a $5–$10/mo VPS",
    },
    wati: {
      ar: "غير متاح (SaaS)",
      en: "N/A (SaaS)",
    },
    respondio: {
      ar: "غير متاح (SaaS)",
      en: "N/A (SaaS)",
    },
    rasayel: {
      ar: "غير متاح (SaaS)",
      en: "N/A (SaaS)",
    },
    localBots: {
      ar: "بوتات متصفح ثقيلة (RAM عالية)",
      en: "Heavy browser bots",
    },
  },
];

export const COMMERCIAL_FAQ: FaqItem[] = [
  {
    id: "rent-to-own",
    question: {
      ar: "إيه اللي بيحصل بعد 12 شهر في باقة الشراكة؟",
      en: "What happens after 12 months on the Partnership Plan?",
    },
    keyPoint: {
      ar: "الرخصة التجارية الدايمة لشركتك بتبقى بتاعتك، من غير جنيه زيادة.",
      en: "The perpetual commercial license is yours, at no extra cost.",
    },
    answer: {
      ar: "بتدفع الاشتراك الشهري 12 شهر، وإحنا في المقابل بنركّب السيستم على سيرفرك وبنديره ونحدّثه ونتابعه معاك. أول ما السنة تخلص بتاخد رخصة تجارية دايمة للنسخة اللي شغالة عندك، من غير أي رسوم ترخيص. تفضل تشغّلها على سيرفرك للأبد. ولو حبيت تكمّل معانا تحديثات ودعم بأولوية، في عقد صيانة سنوي اختياري، والقرار قرارك.",
      en: "You pay the monthly retainer for 12 months, and in return we install, run, update and monitor the system on your server. When the year ends, you get a perpetual commercial license for the instance that's already running, with no license fee. Keep it on your server forever. If you want ongoing updates and priority support, there's an optional annual SLA, and that's your call.",
    },
  },
  {
    id: "baileys-vs-meta",
    question: {
      ar: "نربط بـ Baileys ولا بـ Meta Cloud API الرسمي؟",
      en: "Should we connect through Baileys or the official Meta Cloud API?",
    },
    keyPoint: {
      ar: "Meta الرسمي للشغل الكبير والحملات، وBaileys للتجربة السريعة والشغل الصغير.",
      en: "Official Meta for volume and campaigns, Baileys for a fast pilot or a small business.",
    },
    answer: {
      ar: "السيستم بيشتغل بالطريقتين. لو شغلك كبير أو بتبعت حملات منظمة، Meta Cloud API الرسمي هو الأنسب: الاتصال رسمي وبتدفع لميتا على طول من غير وسيط ياخد هامش. ولو بتجرب أو شغلك صغير ومحتاج ترد على عملاء كلموك هم الأول، Baileys بيجهز في وقت أقل. وبنقولها من الأول: الاتصال غير الرسمي فيه خطر إن الرقم يتقيّد لو اتستخدم في سبام أو رسايل جماعية محدش طلبها، والالتزام بسياسة واتساب مسؤولية صاحب الرقم. هنختار معاك الأنسب لحجم شغلك.",
      en: "The system runs on both. If you're big or you send structured campaigns, the official Meta Cloud API fits best: it's an official connection and you pay Meta directly with no middleman markup. If you're piloting, or you're small and mostly replying to customers who wrote first, Baileys gets you live faster. And we say it upfront: an unofficial connection can get a number restricted if it's used for spam or bulk messages nobody asked for, and following WhatsApp's policy is the number owner's responsibility. We'll pick the right one with you for your volume.",
    },
  },
  {
    id: "infra-and-ai-costs",
    question: {
      ar: "مين بيدفع السيرفر وفاتورة الـ AI؟",
      en: "Who pays for the server and the AI API?",
    },
    keyPoint: {
      ar: "رصيد Google Vertex AI بقيمة اسمية تصل إلى $300 للاستخدام المؤهل خلال 90 يوم طالما الرصيد متاح (منفصل عن رسوم الاشتراك)، وبعدها بتدفع لجوجل مباشرة من غير هامش.",
      en: "Up to $300 Google Vertex AI credit for eligible usage for up to 90 days while credit remains valid (separate from subscription fees), then you pay Google directly with no markup.",
    },
    answer: {
      ar: "السيرفر بتدفعه إنت مباشرة لمزوّد الاستضافة، وبيبقى حوالي 5 لـ 10 دولار في الشهر، لأن السيستم خفيف (حوالي 96 MiB رام وهو فاضي). والـ AI بتدفعه لجوجل مباشرة على حسب الاستخدام، من غير ولا هامش مننا. وعشان نخفف تكلفة البداية، بنظبط معاك Google Cloud وVertex AI وقت التركيب ونفعّل رصيد بقيمة اسمية تصل إلى 300 دولار (حوالي 15,000 ج.م أو 1,125 ريال) للاستخدام المؤهل لمدة تصل إلى 90 يوم طالما الرصيد متاح — ده منفصل عن رسوم الاشتراك وليس استرداداً لها. (خاضع لشروط Google Cloud للحسابات الجديدة؛ الرصيد غير المستهلك لا يمثل وفراً نقدياً.)",
      en: "You pay the server straight to your hosting provider, around $5 to $10 a month, because the system is light (about 96 MiB of RAM at idle). You pay the AI straight to Google on usage, with zero markup from us. To ease early usage costs, we set up Google Cloud and Vertex AI with you during install and activate up to $300 in credit (about 15,000 EGP or 1,125 SAR) for eligible usage for up to 90 days while the credit remains valid — separate from subscription fees. (Subject to Google Cloud eligibility terms for new billing accounts; unused credit does not produce savings.)",
    },
  },
  {
    id: "dual-licensing",
    question: {
      ar: "ينفع ننقل من رخصة MPL-2.0 لرخصة تجارية خاصة؟",
      en: "Can we move from MPL-2.0 to a private commercial license?",
    },
    keyPoint: {
      ar: "أيوه، عن طريق الترخيص المزدوج للشركات والوكالات.",
      en: "Yes, through dual licensing for companies and agencies.",
    },
    answer: {
      ar: "أيوه. السيستم بيشتغل بترخيص مزدوج: النواة مفتوحة المصدر تحت MPL-2.0، وفي نفس الوقت في رخصة تجارية خاصة. الرخصة دي بتوصلك لو كملت 12 شهر في باقة الشراكة، أو لو اشتريتها مباشرة من الباقة التالتة. بتديك الحق تعدّل في الكود جوه شركتك لنفسك، ولو وكالة بتديك كمان البراندينج الخاص وحق إعادة البيع لعملاءك.",
      en: "Yes. The system is dual licensed: the open-source core is under MPL-2.0, and there's a separate private commercial license. It reaches you after 12 months on the Partnership Plan, or you can buy it outright with the third tier. It lets you modify the code privately inside your company, and for agencies it adds custom branding and the right to resell to your clients.",
    },
  },
];

export interface WhatsAppCtaParams {
  locale: Locale;
  marketId: MarketId;
  tierName: string;
  buyoutMode?: BuyoutMode;
  calculatorInputs?: CalculatorInputs;
  calculatorAdjusted?: boolean;
  estimatedAnnualSavings?: number;
}

export function buildWhatsAppHref(params: WhatsAppCtaParams): string {
  const market = MARKETS[params.marketId];
  const lines: string[] = [];

  if (params.locale === "ar") {
    lines.push("مرحباً فريق Fable، أرغب في مناقشة تشغيل نظام Fable Agentic WhatsApp:");
    lines.push(`• السوق والعملة: ${market.label.ar} (${market.id})`);
    lines.push(
      `• الباقة المختارة: ${params.tierName}${
        params.buyoutMode
          ? ` (${params.buyoutMode === "agency" ? "رخصة وكالات White-Label" : "رخصة شركة واحدة"})`
          : ""
      }`,
    );
    if (params.calculatorAdjusted && params.calculatorInputs) {
      lines.push("• معطيات حاسبة التكلفة:");
      lines.push(`  - حجم الفريق: ${params.calculatorInputs.teamSize} موظفين`);
      lines.push(
        `  - جهات الاتصال النشطة شهرياً: ${formatCount(params.calculatorInputs.monthlyActiveContacts)}`,
      );
      lines.push(
        `  - ردود الذكاء الاصطناعي شهرياً: ${formatCount(params.calculatorInputs.monthlyAiReplies)}`,
      );
      if (params.estimatedAnnualSavings && params.estimatedAnnualSavings > 0) {
        lines.push(
          `  - التوفير السنوي المقدر: ${formatCurrency(params.estimatedAnnualSavings, market, "ar")}`,
        );
      }
    }
  } else {
    lines.push("Hello Fable team, I would like to discuss deploying Fable Agentic WhatsApp:");
    lines.push(`• Market & Currency: ${market.label.en} (${market.id})`);
    lines.push(
      `• Selected Tier: ${params.tierName}${
        params.buyoutMode
          ? ` (${params.buyoutMode === "agency" ? "Agency White-Label" : "Single Company"})`
          : ""
      }`,
    );
    if (params.calculatorAdjusted && params.calculatorInputs) {
      lines.push("• ROI Calculator Inputs:");
      lines.push(`  - Team Size: ${params.calculatorInputs.teamSize} agents`);
      lines.push(
        `  - Monthly Active Contacts (MAC): ${formatCount(params.calculatorInputs.monthlyActiveContacts)}`,
      );
      lines.push(
        `  - Monthly AI Replies: ${formatCount(params.calculatorInputs.monthlyAiReplies)}`,
      );
      if (params.estimatedAnnualSavings && params.estimatedAnnualSavings > 0) {
        lines.push(
          `  - Est. Annual Savings: ${formatCurrency(params.estimatedAnnualSavings, market, "en")}`,
        );
      }
    }
  }

  const encoded = encodeURIComponent(lines.join("\n"));
  return `https://wa.me/${WHATSAPP_CONTACT_NUMBER}?text=${encoded}`;
}
