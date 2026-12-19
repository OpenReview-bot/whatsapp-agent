import {
  ArrowUpRight,
  Calculator,
  Gift,
  Minus,
  Plus,
  RotateCcw,
  TrendingDown,
} from "lucide-react";
import {
  CALCULATOR_BOUNDS,
  DEFAULT_CALCULATOR_INPUTS,
  buildWhatsAppHref,
  formatCount,
  formatCurrency,
  type CalculatorInputs,
  type Locale,
  type MarketId,
  type RoiCalculationResult,
} from "../data/pricing";

interface RoiCalculatorProps {
  marketId: MarketId;
  locale: Locale;
  inputs: CalculatorInputs;
  onChange: (next: CalculatorInputs) => void;
  onReset: () => void;
  isAdjusted: boolean;
  result: RoiCalculationResult;
}

interface SliderControlProps {
  id: string;
  label: string;
  helper: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unitLabel: string;
  onChange: (value: number) => void;
  decreaseLabel: string;
  increaseLabel: string;
}

function SliderControl({
  id,
  label,
  helper,
  value,
  min,
  max,
  step,
  unitLabel,
  onChange,
  decreaseLabel,
  increaseLabel,
}: SliderControlProps) {
  const decrement = () => onChange(Math.max(min, value - step));
  const increment = () => onChange(Math.min(max, value + step));

  return (
    <div className="rounded-xl border border-[#E4E4DF] bg-[#F8F8F6] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <label htmlFor={id} className="block text-sm font-bold text-[#18181B]">
            {label}
          </label>
          <span className="text-xs text-[#52525B]">{helper}</span>
        </div>

        <div className="inline-flex items-center gap-1.5 rounded-lg border border-[#E4E4DF] bg-white p-1">
          <button
            type="button"
            onClick={decrement}
            disabled={value <= min}
            aria-label={decreaseLabel}
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[#18181B] hover:bg-[#F3F3EE] disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-[#047857]"
          >
            <Minus className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <span
            dir="ltr"
            className="tabular-nums min-w-[4.5rem] px-1 text-center text-sm font-extrabold text-[#0B3B2E]"
          >
            {formatCount(value)}
          </span>
          <button
            type="button"
            onClick={increment}
            disabled={value >= max}
            aria-label={increaseLabel}
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[#18181B] hover:bg-[#F3F3EE] disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-[#047857]"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="mt-3">
        <input
          id={id}
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          className="fable-slider w-full cursor-pointer"
        />
        <div className="mt-1.5 flex items-center justify-between text-[11px] font-medium text-[#71717A]">
          <span dir="ltr" className="tabular-nums">
            {formatCount(min)} {unitLabel}
          </span>
          <span dir="ltr" className="tabular-nums">
            {formatCount(max)} {unitLabel}
          </span>
        </div>
      </div>
    </div>
  );
}

export function RoiCalculator({
  marketId,
  locale,
  inputs,
  onChange,
  onReset,
  isAdjusted,
  result,
}: RoiCalculatorProps) {
  const isAr = locale === "ar";
  const maxBarValue = Math.max(...result.items.map((item) => item.annualLocal), 1);

  const ctaHref = buildWhatsAppHref({
    locale,
    marketId,
    tierName: isAr ? "باقة الشراكة (حسب حاسبة التكلفة)" : "Partnership Plan (via ROI Calculator)",
    calculatorInputs: inputs,
    calculatorAdjusted: true,
    estimatedAnnualSavings: result.estimatedAnnualSavings,
  });

  return (
    <div className="rounded-2xl border border-[#E4E4DF] bg-white p-6 shadow-xs sm:p-8">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#E4E4DF] pb-5">
        <div className="max-w-2xl">
          <div className="inline-flex items-center gap-2 rounded-full bg-[#ECFDF5] px-3 py-1 text-xs font-bold text-[#065F46] border border-[#A7F3D0]">
            <Calculator className="h-3.5 w-3.5" aria-hidden="true" />
            {isAr ? "احسب فاتورتك الحقيقية لسنة كاملة" : "Your real 12-month bill"}
          </div>
          <h2 className="mt-3 text-2xl font-extrabold tracking-tight text-[#18181B] sm:text-3xl">
            {isAr
              ? "لو شغلك على Wati أو Respond.io أو Rasayel، ده اللي بتدفعه فعلاً في سنة"
              : "If you run on Wati, Respond.io or Rasayel, this is what you really pay in a year"}
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-[#52525B]">
            {isAr
              ? "حرّك الأرقام على حجم شغلك: كام موظف، وكام عميل بيكلمك في الشهر، وكام رد بالـ AI. هتشوف اشتراك المنصة، وسعر الموظف الزيادة، وغرامة العملاء الزيادة، جنب تكلفة Fable بالسيرفر وAPI جوجل. الأرقام تقديرات مبنية على أسعار المنصات المعلنة."
              : "Move the sliders to match your business: how many agents, how many customers write to you each month, how many AI replies. You'll see the platform subscription, the extra-seat price and the contact-overage penalty, next to Fable's cost including the server and Google's API. These are estimates based on the platforms' published pricing."}
          </p>
        </div>

        {isAdjusted ? (
          <button
            type="button"
            onClick={onReset}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[#E4E4DF] bg-[#F8F8F6] px-3 py-2 text-xs font-semibold text-[#3F3F46] hover:bg-[#EFEFE8] focus-visible:outline-2 focus-visible:outline-[#047857]"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{isAr ? "إعادة للافتراضي" : "Reset defaults"}</span>
          </button>
        ) : null}
      </div>

      <div className="mt-6 grid grid-cols-1 gap-8 lg:grid-cols-12">
        {/* Left: Controls */}
        <div className="space-y-4 lg:col-span-5">
          <SliderControl
            id="roi-team-size"
            label={isAr ? "حجم الفريق (الموظفون / المقاعد)" : "Team Size (Agents / Seats)"}
            helper={
              isAr
                ? "Fable: مقاعد غير محدودة ($0/مقعد)"
                : "Fable: Unlimited seats ($0/agent)"
            }
            value={inputs.teamSize}
            min={CALCULATOR_BOUNDS.teamSize.min}
            max={CALCULATOR_BOUNDS.teamSize.max}
            step={CALCULATOR_BOUNDS.teamSize.step}
            unitLabel={isAr ? "موظف" : "seats"}
            onChange={(teamSize) => onChange({ ...inputs, teamSize })}
            decreaseLabel={isAr ? "تقليل عدد الموظفين" : "Decrease team size"}
            increaseLabel={isAr ? "زيادة عدد الموظفين" : "Increase team size"}
          />

          <SliderControl
            id="roi-mac"
            label={
              isAr
                ? "جهات الاتصال النشطة شهرياً (MAC)"
                : "Monthly Active Contacts (MAC)"
            }
            helper={
              isAr
                ? "المنصات تفرض رسوم تجاوز عند زيادة العملاء"
                : "SaaS platforms charge per-100 contact overages"
            }
            value={inputs.monthlyActiveContacts}
            min={CALCULATOR_BOUNDS.monthlyActiveContacts.min}
            max={CALCULATOR_BOUNDS.monthlyActiveContacts.max}
            step={CALCULATOR_BOUNDS.monthlyActiveContacts.step}
            unitLabel={isAr ? "عميل" : "MAC"}
            onChange={(monthlyActiveContacts) => onChange({ ...inputs, monthlyActiveContacts })}
            decreaseLabel={isAr ? "تقليل جهات الاتصال" : "Decrease monthly active contacts"}
            increaseLabel={isAr ? "زيادة جهات الاتصال" : "Increase monthly active contacts"}
          />

          <SliderControl
            id="roi-ai-replies"
            label={isAr ? "ردود الذكاء الاصطناعي شهرياً" : "Monthly AI Replies"}
            helper={
              isAr
                ? "Fable يمرر تكلفة Gemini API مباشرة بدون هامش ربح"
                : "Fable passes through direct Gemini API cost with 0% markup"
            }
            value={inputs.monthlyAiReplies}
            min={CALCULATOR_BOUNDS.monthlyAiReplies.min}
            max={CALCULATOR_BOUNDS.monthlyAiReplies.max}
            step={CALCULATOR_BOUNDS.monthlyAiReplies.step}
            unitLabel={isAr ? "رد" : "replies"}
            onChange={(monthlyAiReplies) => onChange({ ...inputs, monthlyAiReplies })}
            decreaseLabel={isAr ? "تقليل الردود الشهرية" : "Decrease monthly AI replies"}
            increaseLabel={isAr ? "زيادة الردود الشهرية" : "Increase monthly AI replies"}
          />

          <p className="text-xs leading-relaxed text-[#71717A]">
            {isAr ? (
              <>
                الافتراضي:{" "}
                <span dir="ltr" className="tabular-nums">
                  {DEFAULT_CALCULATOR_INPUTS.teamSize}
                </span>{" "}
                موظفين،{" "}
                <span dir="ltr" className="tabular-nums">
                  {formatCount(DEFAULT_CALCULATOR_INPUTS.monthlyActiveContacts)}
                </span>{" "}
                عميل نشط،{" "}
                <span dir="ltr" className="tabular-nums">
                  {formatCount(DEFAULT_CALCULATOR_INPUTS.monthlyAiReplies)}
                </span>{" "}
                رد شهرياً. التقدير بالدولار محوّل بسعر{" "}
                <span dir="ltr" className="tabular-nums">
                  1 USD = {result.market.usdToLocalRate} {result.market.code}
                </span>
                .
              </>
            ) : (
              <>
                Default scenario: {DEFAULT_CALCULATOR_INPUTS.teamSize} seats,{" "}
                {formatCount(DEFAULT_CALCULATOR_INPUTS.monthlyActiveContacts)} MAC,{" "}
                {formatCount(DEFAULT_CALCULATOR_INPUTS.monthlyAiReplies)} AI replies/mo. USD SaaS
                tiers converted at{" "}
                <span dir="ltr" className="tabular-nums">
                  1 USD = {result.market.usdToLocalRate} {result.market.code}
                </span>
                .
              </>
            )}
          </p>
        </div>

        {/* Right: Visual Comparison Bars + Savings Callout */}
        <div className="flex flex-col justify-between gap-6 lg:col-span-7">
          {/* Estimated Annual Savings Callout Card */}
          <div className="rounded-2xl bg-[#0B3B2E] p-5 text-[#EAF5EF] sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div role="status" aria-live="polite" aria-atomic="true">
                  <div className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-[#A7F3D0]">
                    <TrendingDown className="h-4 w-4" aria-hidden="true" />
                    <span>
                      {isAr ? "التوفير السنوي المقدر" : "Estimated Annual Savings"}
                    </span>
                  </div>
                  <div className="mt-2 flex flex-wrap items-baseline gap-3">
                    <span
                      dir="ltr"
                      className="tabular-nums text-3xl font-extrabold tracking-tight text-white sm:text-4xl"
                    >
                      {formatCurrency(result.estimatedAnnualSavings, result.market, locale)}
                    </span>
                    {result.savingsPercentVsAvg > 0 ? (
                      <span
                        dir="ltr"
                        className="tabular-nums rounded-full bg-[#047857] px-2.5 py-1 text-xs font-bold text-white"
                      >
                        -{result.savingsPercentVsAvg}%
                      </span>
                    ) : null}
                  </div>
                </div>
                <p className="mt-2 text-xs leading-relaxed text-[#CBE4D8]">
                  {isAr ? (
                    <>
                      مقارنة بمتوسط إنفاق منصات SaaS السنوي (
                      <span dir="ltr" className="tabular-nums font-semibold text-white">
                        {formatCurrency(result.averageSaasAnnualLocal, result.market, locale)}
                      </span>
                      )، ويصل التوفير حتى{" "}
                      <span dir="ltr" className="tabular-nums font-semibold text-white">
                        {formatCurrency(result.maxAnnualSavings, result.market, locale)}
                      </span>{" "}
                      مقابل {result.highestSaas.name} — بالإضافة إلى امتلاكك الدائم للرخصة بعد السنة الأولى.
                    </>
                  ) : (
                    <>
                      Compared to average SaaS annual spend (
                      <span dir="ltr" className="tabular-nums font-semibold text-white">
                        {formatCurrency(result.averageSaasAnnualLocal, result.market, locale)}
                      </span>
                      ), saving up to{" "}
                      <span dir="ltr" className="tabular-nums font-semibold text-white">
                        {formatCurrency(result.maxAnnualSavings, result.market, locale)}
                      </span>{" "}
                      vs. {result.highestSaas.name} — plus perpetual ownership after Month 12.
                    </>
                  )}
                </p>
              </div>
            </div>
          </div>

          {/* Horizontal Comparison Bars */}
          <div className="space-y-4">
            <div className="flex items-center justify-between text-xs font-semibold text-[#52525B]">
              <span>
                {isAr ? "مقارنة إجمالي إنفاق 12 شهراً" : "12-Month Total Spend Comparison"}
              </span>
              <span>{isAr ? "التكلفة السنوية المقدرة" : "Estimated Annual Spend"}</span>
            </div>

            {result.items.map((item) => {
              const widthPercent = Math.max(
                10,
                Math.round((item.annualLocal / maxBarValue) * 100),
              );

              return (
                <div
                  key={item.id}
                  className={`rounded-xl border p-3.5 ${
                    item.isFable
                      ? "border-[#047857] bg-[#ECFDF5]/60"
                      : "border-[#E4E4DF] bg-[#F8F8F6]/70"
                  }`}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span
                        className={`text-sm font-bold ${
                          item.isFable ? "text-[#064E3B]" : "text-[#18181B]"
                        }`}
                      >
                        {item.name}
                      </span>
                      {item.isFable ? (
                        <span className="rounded-md bg-[#047857] px-2 py-0.5 text-[11px] font-bold text-white">
                          {item.annualLocal <= result.cheapestSaas.annualLocal
                            ? isAr
                              ? "الأقل تكلفة + تملك"
                              : "Lowest TCO + Own"
                            : isAr
                              ? "ملكية كاملة"
                              : "Own Your Stack"}
                        </span>
                      ) : null}
                    </div>

                    <div className="flex items-baseline gap-2">
                      <span
                        dir="ltr"
                        className={`tabular-nums text-base font-extrabold ${
                          item.isFable ? "text-[#047857]" : "text-[#18181B]"
                        }`}
                      >
                        {formatCurrency(item.annualLocal, result.market, locale)}
                      </span>
                      <span dir="ltr" className="tabular-nums text-xs text-[#71717A]">
                        (~${formatCount(item.annualUsd)}/yr)
                      </span>
                    </div>
                  </div>

                  {/* Bar track */}
                  <div className="mt-2.5 h-2.5 w-full overflow-hidden rounded-full bg-[#E4E4DF]">
                    <div
                      className={`h-full rounded-full transition-[width] duration-200 ${
                        item.isFable ? "bg-[#047857]" : "bg-[#71717A]"
                      }`}
                      style={{ width: `${widthPercent}%` }}
                    />
                  </div>

                  <p className="mt-2 text-xs text-[#52525B]">{item.breakdownNote[locale]}</p>

                  {item.isFable ? (
                    <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-[#D97706]/35 bg-[#FFFBEB] px-3 py-2 text-xs">
                      <Gift
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#047857]"
                        aria-hidden="true"
                      />
                      <div>
                        <p className="font-semibold text-[#064E3B]">
                          {result.market.vertexBonus.roiBadge[locale]}
                        </p>
                        <p className="mt-0.5 text-[11px] text-[#71717A]">
                          {result.market.vertexBonus.legalFootnote[locale]}
                        </p>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E4E4DF] pt-4">
            <p className="text-xs text-[#52525B]">
              {isAr
                ? "هل تريد تفصيلاً مخصصاً لخادمك وحجم محادثاتك الفعلي؟"
                : "Want a tailored infrastructure sizing sheet for your exact volume?"}
            </p>
            <a
              href={ctaHref}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#047857] px-4 py-2.5 text-xs font-bold text-white transition-colors hover:bg-[#065F46] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857]"
            >
              <span>
                {isAr ? "أرسل هذه الأرقام لفريقنا عبر واتساب" : "Send These Numbers via WhatsApp"}
              </span>
              <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
