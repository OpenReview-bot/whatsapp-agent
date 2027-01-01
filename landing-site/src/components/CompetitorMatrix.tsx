import { CheckCircle2, Layers } from "lucide-react";
import { COMPARISON_ROWS, type Locale } from "../data/pricing";

interface CompetitorMatrixProps {
  locale: Locale;
}

export function CompetitorMatrix({ locale }: CompetitorMatrixProps) {
  const isAr = locale === "ar";

  return (
    <div className="space-y-6">
      <div className="max-w-3xl">
        <div className="inline-flex items-center gap-2 rounded-full bg-[#ECFDF5] px-3 py-1 text-xs font-bold text-[#065F46] border border-[#A7F3D0]">
          <Layers className="h-3.5 w-3.5" aria-hidden="true" />
          {isAr ? "قارن بنفسك" : "Compare for yourself"}
        </div>
        <h2 className="mt-3 text-2xl font-extrabold tracking-tight text-[#18181B] sm:text-3xl">
          {isAr
            ? "Fable جنب Wati وRespond.io وRasayel والبوتات المحلية"
            : "Fable next to Wati, Respond.io, Rasayel and local bots"}
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-[#52525B]">
          {isAr
            ? "8 حاجات بتفرق في الفاتورة وفي الشغل اليومي: مين صاحب الداتا، وبتدفع كام على كل موظف، وفي سقف عملاء ولا لأ، وهامش ميتا، والصوت واللهجات، وتقدر تراجع الرد قبل ما يتبعت ولا لأ، والتكاملات، وحجم السيستم على السيرفر."
            : "8 things that change your bill and your daily work: who owns the data, what you pay per agent, whether there's a contact cap, the Meta markup, voice notes and dialects, whether you can review a reply before it's sent, integrations, and how heavy the system is on your server."}
        </p>
      </div>

      <div className="overflow-hidden rounded-2xl border border-[#E4E4DF] bg-white shadow-xs">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] border-collapse text-start text-sm">
            <thead>
              <tr className="border-b border-[#E4E4DF] bg-[#F8F8F6] text-xs font-bold uppercase tracking-wide text-[#52525B]">
                <th
                  scope="col"
                  className="sticky top-0 z-10 w-[18%] bg-[#F8F8F6] px-4 py-4 text-start"
                >
                  {isAr ? "إيه اللي يهمك؟" : "Dimension"}
                </th>
                <th
                  scope="col"
                  className="sticky top-0 z-10 w-[26%] border-x border-[#A7F3D0] bg-[#ECFDF5] px-4 py-4 text-start text-[#064E3B]"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <CheckCircle2 className="h-4 w-4 text-[#047857]" aria-hidden="true" />
                    <span>Fable (whatsapp-agent)</span>
                  </span>
                </th>
                <th scope="col" className="sticky top-0 z-10 w-[14%] bg-[#F8F8F6] px-4 py-4 text-start">
                  Wati
                </th>
                <th scope="col" className="sticky top-0 z-10 w-[14%] bg-[#F8F8F6] px-4 py-4 text-start">
                  Respond.io
                </th>
                <th scope="col" className="sticky top-0 z-10 w-[14%] bg-[#F8F8F6] px-4 py-4 text-start">
                  Rasayel
                </th>
                <th scope="col" className="sticky top-0 z-10 w-[14%] bg-[#F8F8F6] px-4 py-4 text-start">
                  {isAr ? "بوتات محلية بسيطة" : "Local Basic Bots"}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4E4DF]">
              {COMPARISON_ROWS.map((row) => (
                <tr key={row.id} className="hover:bg-[#FAF9F5]/80">
                  <th
                    scope="row"
                    className="px-4 py-4 align-top font-bold text-[#18181B]"
                  >
                    {row.dimension[locale]}
                  </th>
                  <td className="border-x border-[#A7F3D0]/70 bg-[#ECFDF5]/45 px-4 py-4 align-top">
                    <div className="font-semibold text-[#064E3B]">{row.fable[locale]}</div>
                    <div className="mt-1 text-xs font-medium text-[#047857]">
                      {row.fableHighlight[locale]}
                    </div>
                  </td>
                  <td className="px-4 py-4 align-top text-[#52525B]">{row.wati[locale]}</td>
                  <td className="px-4 py-4 align-top text-[#52525B]">{row.respondio[locale]}</td>
                  <td className="px-4 py-4 align-top text-[#52525B]">{row.rasayel[locale]}</td>
                  <td className="px-4 py-4 align-top text-[#52525B]">{row.localBots[locale]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
