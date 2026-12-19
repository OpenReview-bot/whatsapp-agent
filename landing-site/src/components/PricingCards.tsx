import { useState } from "react";
import {
  ArrowUpRight,
  Building2,
  Check,
  Gift,
  Info,
  KeyRound,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  MARKETS,
  buildWhatsAppHref,
  formatCurrency,
  formatPlusAmount,
  formatRange,
  type BuyoutMode,
  type CalculatorInputs,
  type Locale,
  type MarketId,
} from "../data/pricing";

interface PricingCardsProps {
  marketId: MarketId;
  locale: Locale;
  calculatorInputs: CalculatorInputs;
  calculatorAdjusted: boolean;
  estimatedAnnualSavings: number;
}

export function PricingCards({
  marketId,
  locale,
  calculatorInputs,
  calculatorAdjusted,
  estimatedAnnualSavings,
}: PricingCardsProps) {
  const [buyoutMode, setBuyoutMode] = useState<BuyoutMode>("single");
  const [showTerminationTerms, setShowTerminationTerms] = useState(false);

  const market = MARKETS[marketId];
  const isAr = locale === "ar";

  const partnershipTitle = isAr
    ? "باقة الشراكة — التأجير المنتهي بالتمليك"
    : "Partnership Plan — Rent-to-Own";
  const flexibleTitle = isAr
    ? "الباقة المرنة — شهري بدون التزام"
    : "Flexible Plan — Month-to-Month";
  const buyoutTitle = isAr
    ? "امتلاك كامل ورخصة الوكالات"
    : "Ownership & Agency Buyout";

  const partnershipHref = buildWhatsAppHref({
    locale,
    marketId,
    tierName: partnershipTitle,
    calculatorInputs,
    calculatorAdjusted,
    estimatedAnnualSavings,
  });

  const flexibleHref = buildWhatsAppHref({
    locale,
    marketId,
    tierName: flexibleTitle,
    calculatorInputs,
    calculatorAdjusted,
    estimatedAnnualSavings,
  });

  const buyoutHref = buildWhatsAppHref({
    locale,
    marketId,
    tierName: buyoutTitle,
    buyoutMode,
    calculatorInputs,
    calculatorAdjusted,
    estimatedAnnualSavings,
  });

  const partnershipFeatures = isAr
    ? [
        "تنصيب كامل على خادمك (Docker / PostgreSQL أو SQLite WAL)",
        "ربط رقم واتساب (Meta Cloud API المباشر أو Baileys)",
        "عدد غير محدود من الموظفين وجهات الاتصال النشطة (MAC)",
        "تفريغ صوتي وارد وردود صوتية PTT بلهجات عربية متعددة",
        "وضع Copilot للمراجعة والاعتماد بنقرة مع أثر الاستنتاج",
        "إدارة وتحديثات ودعم تقني لمدة 12 شهراً",
      ]
    : [
        "Full deployment on your own server (Docker / PostgreSQL or SQLite WAL)",
        "WhatsApp setup (Direct Meta Cloud API or Browserless Baileys)",
        "Unlimited agents ($0/seat) and unlimited active contacts (MAC)",
        "Native inbound voice transcription + Arabic dialect PTT synthesis",
        "Copilot Mode with confidence score, reasoning trace & 1-click approve",
        "12 months of managed updates, monitoring & priority engineering support",
      ];

  const flexibleFeatures = isAr
    ? [
        "نفس البنية التحتية الكاملة والمزايا دون قيود مقاعد أو عملاء",
        "بدون عقد سنوي — إمكانية الإلغاء في أي شهر",
        "تحديثات وإدارة شهرية مستمرة طوال فترة الاشتراك",
        "دفع رسوم التأسيس الكاملة مقدماً عند البدء",
      ]
    : [
        "Identical self-hosted infrastructure with unlimited seats & contacts",
        "Cancel anytime with zero annual lock-in",
        "Ongoing monthly updates and managed care while active",
        "Full setup and onboarding fee paid upfront before launch",
      ];

  const buyoutFeatures =
    buyoutMode === "single"
      ? isAr
        ? [
            "رخصة تجارية دائمة لشركة واحدة (دفع لمرة واحدة)",
            "شهران من الدعم الفني والإعداد مشمولان في السعر",
            "خيار عقد صيانة سنوي (SLA) بنسبة 15%–20% اختيارياً",
            "ترخيص مزدوج (Dual License) يتيح التخصيص الداخلي الخاص",
          ]
        : [
            "Perpetual single-company commercial license (one-time fee)",
            "2 months of hands-on onboarding & engineering support included",
            "Optional 15%–20% annual SLA for priority upgrades & monitoring",
            "Private commercial license (Dual Licensing) for internal custom code",
          ]
      : isAr
        ? [
            "رخصة وكالات White-Label مع حقوق إعادة البيع للعملاء",
            "تخصيص كامل للعلامة التجارية والواجهة باسم وكالتك",
            "دليل ومعمارية نشر متعدد العملاء (Multi-Tenant Deployment)",
            "تأهيل تقني لفريق الوكالة ونقل كامل للمعرفة التشغيلية",
          ]
        : [
            "Agency White-Label license with commercial resell rights",
            "Custom branding & full white-label cockpit for your clients",
            "Multi-tenant deployment architecture & provisioning guide",
            "Technical enablement workshop for your delivery team",
          ];

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-3 lg:items-stretch">
      {/* Tier 1: Partnership Plan — Rent-to-Own (Highlighted) */}
      <article className="relative flex flex-col rounded-2xl border-2 border-[#047857] bg-white p-6 shadow-sm sm:p-7">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#ECFDF5] px-3 py-1 text-xs font-bold text-[#065F46] border border-[#A7F3D0]">
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            {isAr ? "الأكتر اختياراً" : "Most Popular"}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-[#FFFBEB] px-2.5 py-1 text-xs font-semibold text-[#92400E] border border-[#FDE68A]">
            {isAr ? "بتمتلكه بعد 12 شهر" : "Yours After 12 Months"}
          </span>
        </div>

        <h3 className="text-xl font-bold text-[#18181B]">{partnershipTitle}</h3>
        <p className="mt-1.5 text-sm text-[#52525B]">
          {isAr
            ? "ابدأ من غير رسوم تأسيس، وبعد 12 شهر الرخصة التجارية الدايمة تبقى بتاعتك."
            : "Start with no setup fee, and after 12 months the perpetual commercial license is yours."}
        </p>

        {/* Price Anchor Block */}
        <div className="mt-6 rounded-xl border border-[#E4E4DF] bg-[#F8F8F6] p-4">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-[#52525B]">
            <span>{isAr ? "رسوم التأسيس:" : "Setup Fee:"}</span>
            <div className="flex items-center gap-2">
              <span
                dir="ltr"
                className="tabular-nums text-[#71717A] line-through"
              >
                {formatCurrency(market.partnership.crossedOutSetupAnchor, market, locale)}
              </span>
              <span
                dir="ltr"
                className="tabular-nums rounded-md bg-[#ECFDF5] px-2 py-0.5 font-bold text-[#065F46]"
              >
                {formatCurrency(0, market, locale)}
              </span>
            </div>
          </div>

          <div className="mt-3 flex items-baseline gap-1.5">
            <span
              dir="ltr"
              className="tabular-nums text-3xl font-extrabold tracking-tight text-[#18181B]"
            >
              {formatCurrency(market.partnership.monthlyRetainer, market, locale)}
            </span>
            <span className="text-sm font-medium text-[#52525B]">
              {isAr ? "/ شهرياً" : "/ month"}
            </span>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#E4E4DF] pt-3 text-xs">
            <span className="text-[#52525B]">
              {isAr ? "إجمالي 12 شهراً:" : "Total 12-Month Cost:"}
            </span>
            <span dir="ltr" className="tabular-nums font-bold text-[#18181B]">
              {formatCurrency(market.partnership.total12MonthCost, market, locale)}
            </span>
          </div>

          <div className="mt-2 rounded-lg bg-[#ECFDF5] px-2.5 py-1.5 text-xs font-semibold text-[#065F46]">
            {isAr ? (
              <>
                توفير{" "}
                <span dir="ltr" className="tabular-nums font-bold">
                  {formatCurrency(market.partnership.savingsVsFlexible, market, locale)}
                </span>{" "}
                مقارنة بالباقة المرنة بدون أي مخاطرة تأسيس مقدمة
              </>
            ) : (
              <>
                Saves{" "}
                <span dir="ltr" className="tabular-nums font-bold">
                  {formatCurrency(market.partnership.savingsVsFlexible, market, locale)}
                </span>{" "}
                vs. Month-to-Month with zero upfront risk
              </>
            )}
          </div>
        </div>

        {/* Launch Bonus Pill — $300 Google Vertex AI Credits */}
        <div className="mt-4 rounded-xl border border-[#D97706]/35 bg-[#FFFBEB] p-3 text-xs leading-relaxed text-[#78350F]">
          <div className="flex items-start gap-2">
            <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[#047857] text-white">
              <Gift className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
            <div>
              <p className="font-bold text-[#064E3B]">{market.vertexBonus.pillHeadline[locale]}</p>
              <p className="mt-0.5 text-[11px] font-medium text-[#92400E]">
                {market.vertexBonus.marketingAnchor[locale]}
              </p>
              <p className="mt-1 text-[11px] text-[#71717A]">
                {market.vertexBonus.legalFootnote[locale]}
              </p>
            </div>
          </div>
        </div>

        {/* Rent-to-Own Legal Hook */}
        <div className="mt-4 rounded-xl border border-[#A7F3D0] bg-[#ECFDF5]/60 p-3.5 text-xs leading-relaxed text-[#064E3B]">
          <div className="flex items-start gap-2">
            <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-[#047857]" aria-hidden="true" />
            <div>
              <strong className="font-bold">
                {isAr ? "بند التمليك (Rent-to-Own): " : "Rent-to-Own Guarantee: "}
              </strong>
              {isAr
                ? "عند إتمام 12 شهراً، تحصل شركتك على رخصة تجارية دائمة لنسختك المنصّبة دون أي تكلفة إضافية."
                : "Upon completing 12 months, you receive a perpetual single-company commercial license for your deployed instance at $0 extra cost."}
            </div>
          </div>
        </div>

        <ul className="mt-5 flex-1 space-y-2.5 text-sm text-[#3F3F46]">
          {partnershipFeatures.map((feat) => (
            <li key={feat} className="flex items-start gap-2.5">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#047857]" aria-hidden="true" />
              <span>{feat}</span>
            </li>
          ))}
        </ul>

        {/* Early Termination Protection Disclosure */}
        <div className="mt-5 border-t border-[#E4E4DF] pt-3.5">
          <button
            type="button"
            aria-expanded={showTerminationTerms}
            onClick={() => setShowTerminationTerms((prev) => !prev)}
            className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-[#52525B] hover:text-[#18181B] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857]"
          >
            <Info className="h-3.5 w-3.5 shrink-0 text-[#047857]" aria-hidden="true" />
            <span>
              {isAr
                ? "شروط الإلغاء المبكر قبل 12 شهراً"
                : "Early termination protection terms"}
            </span>
          </button>
          {showTerminationTerms ? (
            <p className="mt-2 rounded-lg border border-[#E4E4DF] bg-[#F8F8F6] p-2.5 text-xs leading-relaxed text-[#52525B]">
              {isAr ? (
                <>
                  في حال الإلغاء قبل إتمام 12 شهراً، يُسدد العميل إما رسوم التأسيس المُعفاة (
                  <span dir="ltr" className="tabular-nums font-semibold text-[#18181B]">
                    {formatCurrency(market.partnership.crossedOutSetupAnchor, market, locale)}
                  </span>
                  ) أو 50% من قيمة الأشهر المتبقية — أيهما أقل.
                </>
              ) : (
                <>
                  Cancelling before 12 months requires paying either the waived setup fee (
                  <span dir="ltr" className="tabular-nums font-semibold text-[#18181B]">
                    {formatCurrency(market.partnership.crossedOutSetupAnchor, market, locale)}
                  </span>
                  ) or 50% of the remaining contract months — whichever is lower.
                </>
              )}
            </p>
          ) : null}
        </div>

        <a
          href={partnershipHref}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-5 inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#047857] px-5 py-3 text-sm font-bold text-white transition-colors hover:bg-[#065F46] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857]"
        >
          <span>{isAr ? "ابدأ باقة الشراكة (0 تأسيس)" : "Start Partnership Plan ($0 Setup)"}</span>
          <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
        </a>
      </article>

      {/* Tier 2: Flexible Plan — Month-to-Month (Strategic Decoy) */}
      <article className="flex flex-col rounded-2xl border border-[#E4E4DF] bg-white p-6 sm:p-7">
        <div className="mb-4 flex items-center justify-between gap-2">
          <span className="inline-flex items-center rounded-full bg-[#F3F3EE] px-3 py-1 text-xs font-semibold text-[#3F3F46]">
            {isAr ? "بدون التزام سنوي" : "No Annual Lock-In"}
          </span>
        </div>

        <h3 className="text-xl font-bold text-[#18181B]">{flexibleTitle}</h3>
        <p className="mt-1.5 text-sm text-[#52525B]">
          {isAr
            ? "عايز تفضل حر؟ ادفع التأسيس مقدم وكمّل شهر بشهر، وألغي وقت ما تحب."
            : "Want to stay free? Pay setup upfront, go month to month, and cancel whenever you like."}
        </p>

        <div className="mt-6 rounded-xl border border-[#E4E4DF] bg-[#F8F8F6] p-4">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-[#52525B]">
            <span>{isAr ? "رسوم التأسيس (مقدماً):" : "Setup Fee (Upfront):"}</span>
            <span dir="ltr" className="tabular-nums font-bold text-[#18181B]">
              {formatCurrency(market.flexible.setupFee, market, locale)}
            </span>
          </div>

          <div className="mt-3 flex items-baseline gap-1.5">
            <span
              dir="ltr"
              className="tabular-nums text-3xl font-extrabold tracking-tight text-[#18181B]"
            >
              {formatCurrency(market.flexible.monthlyRetainer, market, locale)}
            </span>
            <span className="text-sm font-medium text-[#52525B]">
              {isAr ? "/ شهرياً" : "/ month"}
            </span>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#E4E4DF] pt-3 text-xs">
            <span className="text-[#52525B]">
              {isAr ? "إجمالي 12 شهراً:" : "Total 12-Month Cost:"}
            </span>
            <span dir="ltr" className="tabular-nums font-bold text-[#18181B]">
              {formatCurrency(market.flexible.total12MonthCost, market, locale)}
            </span>
          </div>

          <p className="mt-2 rounded-lg border border-[#FDE68A] bg-[#FFFBEB] px-2.5 py-1.5 text-xs font-medium text-[#92400E]">
            {isAr ? (
              <>
                باقة الشراكة أوفر بـ{" "}
                <span dir="ltr" className="tabular-nums font-bold">
                  {formatCurrency(market.partnership.savingsVsFlexible, market, locale)}
                </span>{" "}
                خلال 12 شهراً وتمنحك التمليك الدائم.
              </>
            ) : (
              <>
                Partnership Plan saves{" "}
                <span dir="ltr" className="tabular-nums font-bold">
                  {formatCurrency(market.partnership.savingsVsFlexible, market, locale)}
                </span>{" "}
                over 12 months and includes perpetual ownership.
              </>
            )}
          </p>
        </div>

        {/* Launch Bonus Pill — $300 Google Vertex AI Credits */}
        <div className="mt-4 rounded-xl border border-[#D97706]/35 bg-[#FFFBEB] p-3 text-xs leading-relaxed text-[#78350F]">
          <div className="flex items-start gap-2">
            <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[#047857] text-white">
              <Gift className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
            <div>
              <p className="font-bold text-[#064E3B]">{market.vertexBonus.pillHeadline[locale]}</p>
              <p className="mt-1 text-[11px] text-[#71717A]">
                {market.vertexBonus.legalFootnote[locale]}
              </p>
            </div>
          </div>
        </div>

        <ul className="mt-5 flex-1 space-y-2.5 text-sm text-[#3F3F46]">
          {flexibleFeatures.map((feat) => (
            <li key={feat} className="flex items-start gap-2.5">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#52525B]" aria-hidden="true" />
              <span>{feat}</span>
            </li>
          ))}
        </ul>

        <a
          href={flexibleHref}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-6 inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border border-[#D4D4CE] bg-white px-5 py-3 text-sm font-bold text-[#18181B] transition-colors hover:bg-[#F3F3EE] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857]"
        >
          <span>{isAr ? "اطلب الباقة المرنة" : "Choose Flexible Plan"}</span>
          <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
        </a>
      </article>

      {/* Tier 3: Ownership & Agency Buyout (One-Time License) */}
      <article className="flex flex-col rounded-2xl border border-[#E4E4DF] bg-white p-6 sm:p-7">
        <div className="mb-4 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#0B3B2E] px-3 py-1 text-xs font-semibold text-[#EAF5EF]">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            {isAr ? "رخصة لمرة واحدة" : "One-Time License"}
          </span>
        </div>

        <h3 className="text-xl font-bold text-[#18181B]">{buyoutTitle}</h3>
        <p className="mt-1.5 text-sm text-[#52525B]">
          {isAr
            ? "عايز تمتلك من أول يوم، أو عندك وكالة وعايز تبيعه لعملاءك؟ دفعة واحدة وخلاص."
            : "Want to own it from day one, or run an agency and resell it to your clients? One payment, done."}
        </p>

        {/* Inline Toggle: Single Company vs Agency White-Label */}
        <div
          role="group"
          aria-label={isAr ? "نوع رخصة الامتلاك" : "Buyout license type"}
          className="mt-4 grid grid-cols-2 rounded-xl border border-[#E4E4DF] bg-[#F8F8F6] p-1 text-xs font-semibold"
        >
          <button
            type="button"
            aria-pressed={buyoutMode === "single"}
            onClick={() => setBuyoutMode("single")}
            className={`inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 py-2 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857] ${
              buyoutMode === "single"
                ? "bg-white text-[#18181B] shadow-xs border border-[#E4E4DF]"
                : "text-[#52525B] hover:text-[#18181B]"
            }`}
          >
            <Building2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{isAr ? "شركة واحدة" : "Single Company"}</span>
          </button>
          <button
            type="button"
            aria-pressed={buyoutMode === "agency"}
            onClick={() => setBuyoutMode("agency")}
            className={`inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 py-2 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857] ${
              buyoutMode === "agency"
                ? "bg-white text-[#18181B] shadow-xs border border-[#E4E4DF]"
                : "text-[#52525B] hover:text-[#18181B]"
            }`}
          >
            <KeyRound className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{isAr ? "وكالة (White-Label)" : "Agency (White-Label)"}</span>
          </button>
        </div>

        <div className="mt-4 rounded-xl border border-[#E4E4DF] bg-[#F8F8F6] p-4">
          <div className="text-xs font-medium text-[#52525B]">
            {buyoutMode === "single"
              ? isAr
                ? "رخصة شركة واحدة (دفعة واحدة)"
                : "Single Company License (One-Time)"
              : isAr
                ? "رخصة وكالات White-Label (دفعة واحدة)"
                : "Agency White-Label License (One-Time)"}
          </div>

          <div className="mt-2">
            <span
              dir="ltr"
              className="tabular-nums text-2xl font-extrabold tracking-tight text-[#18181B] sm:text-3xl"
            >
              {buyoutMode === "single"
                ? formatRange(market.buyout.singleMin, market.buyout.singleMax, market, locale)
                : formatPlusAmount(market.buyout.agencyMin, market, locale)}
            </span>
          </div>

          <p className="mt-3 border-t border-[#E4E4DF] pt-3 text-xs text-[#52525B]">
            {buyoutMode === "single"
              ? isAr
                ? "يشمل شهرين دعم وتأسيس + عقد SLA سنوي اختياري (15%–20%)."
                : "Includes 2 months support + optional 15%–20% annual SLA."
              : isAr
                ? "يشمل حقوق إعادة البيع، الهوية الخاصة، ودليل النشر متعدد العملاء."
                : "Includes resell rights, custom branding, and multi-tenant guide."}
          </p>
        </div>

        <ul className="mt-5 flex-1 space-y-2.5 text-sm text-[#3F3F46]">
          {buyoutFeatures.map((feat) => (
            <li key={feat} className="flex items-start gap-2.5">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#047857]" aria-hidden="true" />
              <span>{feat}</span>
            </li>
          ))}
        </ul>

        <a
          href={buyoutHref}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-6 inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#0B3B2E] px-5 py-3 text-sm font-bold text-white transition-colors hover:bg-[#0F4A3A] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857]"
        >
          <span>
            {buyoutMode === "single"
              ? isAr
                ? "اطلب عرض الامتلاك الكامل"
                : "Request Ownership License"
              : isAr
                ? "تواصل لرخصة الوكالات"
                : "Discuss Agency White-Label"}
          </span>
          <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
        </a>
      </article>
    </div>
  );
}
