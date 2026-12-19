import { useState } from "react";
import { ChevronDown, Scale } from "lucide-react";
import { COMMERCIAL_FAQ, type Locale } from "../data/pricing";

interface CommercialFaqProps {
  locale: Locale;
}

export function CommercialFaq({ locale }: CommercialFaqProps) {
  const [openId, setOpenId] = useState<string | null>(COMMERCIAL_FAQ[0]?.id ?? null);
  const isAr = locale === "ar";

  return (
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
      <div className="lg:col-span-4">
        <div className="inline-flex items-center gap-2 rounded-full bg-[#ECFDF5] px-3 py-1 text-xs font-bold text-[#065F46] border border-[#A7F3D0]">
          <Scale className="h-3.5 w-3.5" aria-hidden="true" />
          {isAr ? "من غير لف ودوران" : "Straight answers"}
        </div>
        <h2 className="mt-3 text-2xl font-extrabold tracking-tight text-[#18181B] sm:text-3xl">
          {isAr
            ? "الأسئلة اللي أي صاحب شغل لازم يسألها قبل ما يتعاقد"
            : "The questions every business owner should ask before signing"}
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-[#52525B]">
          {isAr
            ? "إيه اللي بيحصل بعد 12 شهر، ونربط بـ Baileys ولا Meta الرسمي، ومين بيدفع السيرفر وجوجل، والترخيص. كل ده مكتوب هنا قبل ما تتكلم مع حد مننا."
            : "What happens after 12 months, Baileys or official Meta, who pays for the server and Google, and the license. All of it is written here before you ever talk to us."}
        </p>
      </div>

      <div className="space-y-3 lg:col-span-8">
        {COMMERCIAL_FAQ.map((item) => {
          const isOpen = openId === item.id;
          const panelId = `faq-panel-${item.id}`;
          return (
            <div
              key={item.id}
              className="rounded-2xl border border-[#E4E4DF] bg-white transition-colors"
            >
              <button
                type="button"
                aria-expanded={isOpen}
                aria-controls={panelId}
                onClick={() => setOpenId(isOpen ? null : item.id)}
                className="flex w-full cursor-pointer items-center justify-between gap-4 px-5 py-4 text-start focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857]"
              >
                <div>
                  <span className="block text-base font-bold text-[#18181B]">
                    {item.question[locale]}
                  </span>
                  <span className="mt-1 block text-xs font-semibold text-[#047857]">
                    {item.keyPoint[locale]}
                  </span>
                </div>
                <ChevronDown
                  className={`h-5 w-5 shrink-0 text-[#52525B] transition-transform duration-150 ${
                    isOpen ? "rotate-180 text-[#047857]" : ""
                  }`}
                  aria-hidden="true"
                />
              </button>

              {isOpen ? (
                <div
                  id={panelId}
                  className="border-t border-[#E4E4DF] px-5 py-4 text-sm leading-relaxed text-[#3F3F46]"
                >
                  {item.answer[locale]}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
