import {FounderPage} from "./components/Founder";
import "./founder.css";
import { useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Cpu, Languages, Lock, MessageSquare, ShieldCheck } from "lucide-react";
import { CommercialFaq } from "./components/CommercialFaq";
import { CompetitorMatrix } from "./components/CompetitorMatrix";
import { MarketToggle } from "./components/MarketToggle";
import { PricingCards } from "./components/PricingCards";
import { RoiCalculator } from "./components/RoiCalculator";
import {
  DEFAULT_CALCULATOR_INPUTS,
  MARKETS,
  buildWhatsAppHref,
  calculateRoi,
  formatCurrency,
  type CalculatorInputs,
  type Locale,
  type MarketId,
} from "./data/pricing";

export function App() {
  const [locale, setLocale] = useState<Locale>("ar");
  const [marketId, setMarketId] = useState<MarketId>("EG");
  const [calculatorInputs, setCalculatorInputs] = useState<CalculatorInputs>(
    DEFAULT_CALCULATOR_INPUTS,
  );

  const isAr = locale === "ar";
  const dir = isAr ? "rtl" : "ltr";

  useEffect(() => {
    document.documentElement.dir = dir;
    document.documentElement.lang = locale;
  }, [dir, locale]);

  const isCalculatorAdjusted =
    calculatorInputs.teamSize !== DEFAULT_CALCULATOR_INPUTS.teamSize ||
    calculatorInputs.monthlyActiveContacts !== DEFAULT_CALCULATOR_INPUTS.monthlyActiveContacts ||
    calculatorInputs.monthlyAiReplies !== DEFAULT_CALCULATOR_INPUTS.monthlyAiReplies;

  const roiResult = useMemo(
    () => calculateRoi(calculatorInputs, marketId),
    [calculatorInputs, marketId],
  );

  const market = MARKETS[marketId];

  const heroCtaHref = buildWhatsAppHref({
    locale,
    marketId,
    tierName: isAr ? "باقة الشراكة — استشارة تأسيس" : "Partnership Plan — Deployment Consultation",
    calculatorInputs,
    calculatorAdjusted: isCalculatorAdjusted,
    estimatedAnnualSavings: roiResult.estimatedAnnualSavings,
  });

  const navItems = isAr
    ? [
        { href: "#pricing", label: "الباقات" },
        { href: "#calculator", label: "احسب فاتورتك" },
        { href: "#comparison", label: "قارن بينا وبين غيرنا" },
        { href: "#faq", label: "أسئلتك" },
      ]
    : [
        { href: "#pricing", label: "Pricing" },
        { href: "#calculator", label: "Run your numbers" },
        { href: "#comparison", label: "How we compare" },
        { href: "#faq", label: "Questions to ask" },
      ];

  const proofPills = isAr
    ? [
        { icon: Lock, text: "السيستم على سيرفرك والداتا عندك" },
        { icon: Cpu, text: "بيشتغل على سيرفر بـ 5–10 دولار في الشهر (~96 MiB رام)" },
        { icon: ShieldCheck, text: "صفر على الموظف، صفر سقف عملاء، صفر هامش على ميتا" },
      ]
    : [
        { icon: Lock, text: "Runs on your server, your data stays with you" },
        { icon: Cpu, text: "Runs on a $5–$10/month server (~96 MiB RAM)" },
        { icon: ShieldCheck, text: "$0 per seat, no contact cap, no Meta markup" },
      ];

  return (
    <div dir={dir} className="min-h-screen bg-[#F8F8F6] text-[#18181B]">
      {/* Sticky Top Navigation */}
      <header className="sticky top-0 z-30 border-b border-[#E4E4DF] bg-[#F8F8F6]/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-8">
          <a
            href="#top"
            className="inline-flex items-center gap-2.5 text-lg font-extrabold tracking-tight text-[#18181B] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857]"
          >
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-[#047857] text-white">
              <MessageSquare className="h-4 w-4" aria-hidden="true" />
            </span>
            <span>Fable</span>
          </a>

          <nav
            aria-label={isAr ? "روح للجزء اللي يهمك" : "Primary navigation"}
            className="hidden items-center gap-6 md:flex"
          >
            {navItems.map((item) => (
              <a
                key={item.href}
                href={item.href}
                className="text-sm font-semibold text-[#52525B] transition-colors hover:text-[#18181B]"
              >
                {item.label}
              </a>
            ))}
          </nav>

          <div className="flex items-center gap-2">
            <MarketToggle
              marketId={marketId}
              onMarketChange={setMarketId}
              locale={locale}
              compact
            />

            <button
              type="button"
              onClick={() => setLocale((prev) => (prev === "ar" ? "en" : "ar"))}
              aria-label={isAr ? "Switch to English" : "التبديل إلى العربية"}
              className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-xl border border-[#E4E4DF] bg-white px-3 py-1.5 text-xs font-bold text-[#18181B] transition-colors hover:bg-[#F3F3EE] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857]"
            >
              <Languages className="h-3.5 w-3.5 text-[#047857]" aria-hidden="true" />
              <span>{isAr ? "EN" : "العربية"}</span>
            </button>
          </div>
        </div>
      </header>

      <main id="top">
        {isAr ? <FounderPage props={{marketId,onMarketChange:setMarketId,calculatorInputs,calculatorAdjusted:isCalculatorAdjusted,estimatedAnnualSavings:roiResult.estimatedAnnualSavings}} calculator={<section id="calculator"><RoiCalculator marketId={marketId} locale={locale} inputs={calculatorInputs} onChange={setCalculatorInputs} onReset={()=>setCalculatorInputs(DEFAULT_CALCULATOR_INPUTS)} isAdjusted={isCalculatorAdjusted} result={roiResult}/></section>} comparison={<section id="comparison"><CompetitorMatrix locale={locale}/></section>}/> : <>
        {/* Hero Section */}
        <section className="border-b border-[#E4E4DF] bg-white">
          <div className="mx-auto max-w-7xl px-4 py-14 sm:px-6 sm:py-20 lg:px-8">
            <div className="max-w-4xl">
              <div className="inline-flex items-center gap-2 rounded-full border border-[#A7F3D0] bg-[#ECFDF5] px-3.5 py-1.5 text-xs font-bold text-[#065F46]">
                <span>Fable Agentic WhatsApp</span>
                <span aria-hidden="true">•</span>
                <span>
                  {isAr
                    ? "بنية تحتية ذاتية الاستضافة لمبيعات وإشراف واتساب بالذكاء الاصطناعي"
                    : "Self-Hosted AI Sales & Moderation Infrastructure"}
                </span>
              </div>

              <h1 className="mt-5 text-3xl font-extrabold tracking-tight text-[#18181B] sm:text-5xl sm:leading-[1.15]">
                {isAr
                  ? "بتدفع كام كل شهر عشان واتساب يبيعلك؟ احسبها صح، وبعدين شغّل السيستم على سيرفرك"
                  : "What do you pay every month for WhatsApp to sell for you? Do the math, then run it on your own server"}
              </h1>

              <p className="mt-4 max-w-3xl text-base leading-relaxed text-[#52525B] sm:text-lg">
                {isAr
                  ? "اشتراك المنصة، وفوقه سعر كل موظف زيادة، وفوقه غرامة لما عملاءك يعدّوا الحد، وفوقهم هامش على رسايل ميتا. فاتورة بتكبر كل ما شغلك يكبر. Fable بيرد على عملاءك 24 ساعة بلهجتهم، بالنص وبالصوت، وإنت بتراجع وتعتمد بضغطة واحدة. من غير رسوم على الموظف، ومن غير سقف عملاء، وبعد 12 شهر الرخصة بتبقى بتاعتك."
                  : "A platform subscription, plus a fee for every extra seat, plus a penalty when your contacts pass the limit, plus a markup on Meta messages. A bill that grows every time your business does. Fable answers your customers 24/7 in their own dialect, in text and voice notes, and you review and approve with one click. No per-seat fees, no contact cap, and after 12 months the license is yours."}
              </p>

              <div className="mt-7 flex flex-wrap items-center gap-3">
                <a
                  href="#pricing"
                  className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-[#047857] px-6 py-3 text-sm font-bold text-white transition-colors hover:bg-[#065F46] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857]"
                >
                  <span>{isAr ? "استعرض الباقات والتسعير" : "Explore Pricing Tiers"}</span>
                </a>
                <a
                  href="#calculator"
                  className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl border border-[#D4D4CE] bg-white px-6 py-3 text-sm font-bold text-[#18181B] transition-colors hover:bg-[#F3F3EE] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857]"
                >
                  <span>
                    {isAr ? "احسب توفيرك السنوي مقابل SaaS" : "Calculate Your 12-Month Savings"}
                  </span>
                </a>
              </div>

              <ul className="mt-8 flex flex-wrap gap-3">
                {proofPills.map(({ icon: Icon, text }) => (
                  <li
                    key={text}
                    className="inline-flex items-center gap-2 rounded-xl border border-[#E4E4DF] bg-[#F8F8F6] px-3.5 py-2 text-xs font-semibold text-[#3F3F46]"
                  >
                    <Icon className="h-4 w-4 shrink-0 text-[#047857]" aria-hidden="true" />
                    <span>{text}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        {/* Pricing Section */}
        <section id="pricing" className="mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:px-8">
          <div className="mb-10 flex flex-wrap items-end justify-between gap-6">
            <div className="max-w-2xl">
              <h2 className="text-2xl font-extrabold tracking-tight text-[#18181B] sm:text-4xl">
                {isAr
                  ? "ادفع 12 شهر، وبعدها السيستم بتاعك"
                  : "Pay for 12 months, then it's yours"}
              </h2>
              <p className="mt-2.5 text-sm leading-relaxed text-[#52525B] sm:text-base">
                {isAr
                  ? "اختار السوق وشوف الأسعار بعملتك. في باقة الشراكة مفيش رسوم تأسيس، ولما تخلص 12 شهر بتاخد رخصة تجارية دايمة لنسختك من غير ما تدفع جنيه زيادة."
                  : "Pick your market and see prices in your currency. The Partnership Plan has no setup fee, and after 12 months you get a perpetual commercial license for your instance at no extra cost."}
              </p>
            </div>

            <MarketToggle
              marketId={marketId}
              onMarketChange={setMarketId}
              locale={locale}
              showAedNote
            />
          </div>

          <PricingCards
            marketId={marketId}
            locale={locale}
            calculatorInputs={calculatorInputs}
            calculatorAdjusted={isCalculatorAdjusted}
            estimatedAnnualSavings={roiResult.estimatedAnnualSavings}
          />
        </section>

        {/* Interactive ROI Calculator Section */}
        <section
          id="calculator"
          className="border-y border-[#E4E4DF] bg-[#F3F3EE]/60 py-16"
        >
          <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
            <RoiCalculator
              marketId={marketId}
              locale={locale}
              inputs={calculatorInputs}
              onChange={setCalculatorInputs}
              onReset={() => setCalculatorInputs(DEFAULT_CALCULATOR_INPUTS)}
              isAdjusted={isCalculatorAdjusted}
              result={roiResult}
            />
          </div>
        </section>

        {/* Competitor Comparison Matrix */}
        <section id="comparison" className="mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:px-8">
          <CompetitorMatrix locale={locale} />
        </section>

        {/* Commercial & Legal FAQ */}
        <section id="faq" className="border-t border-[#E4E4DF] bg-white py-16">
          <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
            <CommercialFaq locale={locale} />
          </div>
        </section>

        {/* Closing B2B CTA Band */}
        <section className="bg-[#0B3B2E] text-[#EAF5EF]">
          <div className="mx-auto flex max-w-7xl flex-col items-start justify-between gap-6 px-4 py-14 sm:px-6 md:flex-row md:items-center lg:px-8">
            <div className="max-w-2xl">
              <h2 className="text-2xl font-extrabold tracking-tight text-white sm:text-3xl">
                {isAr
                  ? "جاهز تشغّل مبيعات واتساب على سيستم بتاعك؟"
                  : "Ready to run WhatsApp sales on a system you own?"}
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-[#CBE4D8]">
                {isAr ? (
                  <>
                    ابعتلنا على واتساب حجم فريقك وعدد عملاءك، وهنقولك التوفير الحقيقي بالأرقام (دلوقتي{" "}
                    <span dir="ltr" className="tabular-nums font-bold text-white">
                      {formatCurrency(roiResult.estimatedAnnualSavings, market, locale)}
                    </span>{" "}
                    في السنة) ونجهز لك خطة التشغيل.
                  </>
                ) : (
                  <>
                    Send us your team size and contact volume on WhatsApp and we'll give you the real savings in numbers, right now an estimated{" "}
                    <span dir="ltr" className="tabular-nums font-bold text-white">
                      {formatCurrency(roiResult.estimatedAnnualSavings, market, locale)}
                    </span>{" "}
                    a year, and we'll prepare your rollout plan.
                  </>
                )}
              </p>
            </div>

            <a
              href={heroCtaHref}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-12 shrink-0 items-center justify-center gap-2 rounded-xl bg-white px-6 py-3 text-sm font-bold text-[#0B3B2E] transition-colors hover:bg-[#ECFDF5] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
            >
              <span>{isAr ? "تواصل عبر واتساب الآن" : "Talk to Us on WhatsApp"}</span>
              <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
            </a>
          </div>
        </section>
      </>}
      </main>

      <footer className="border-t border-[#E4E4DF] bg-[#F8F8F6] py-6 text-xs text-[#52525B]">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
          <span>
            © {new Date().getFullYear()} Fable Agentic WhatsApp (whatsapp-agent)
          </span>
          <span>
            {isAr
              ? "الكود متاح برخصة MPL-2.0 والترخيص التجاري الخاص حسب العقد"
              : "MPL-2.0 Open Source + Private Commercial Dual Licensing"}
          </span>
        </div>
      </footer>
    </div>
  );
}
