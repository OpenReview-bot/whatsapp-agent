import {
  useState,
  type ReactNode,
  Children,
  isValidElement,
  cloneElement,
  type ReactElement,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import raw from "../copy/founder.md?raw";
import {
  MARKETS,
  buildWhatsAppHref,
  type MarketId,
  type CalculatorInputs,
} from "../data/pricing";
import { MarketToggle } from "./MarketToggle";
import { ArrowUpRight } from "lucide-react";
type Props = {
  marketId: MarketId;
  onMarketChange: (market: MarketId) => void;
  calculatorInputs: CalculatorInputs;
  calculatorAdjusted: boolean;
  estimatedAnnualSavings: number;
};
function N({ v, unit = "" }: { v: number | string; unit?: string }) {
  return (
    <bdi className="tabular-nums" dir="ltr">
      {typeof v === "number" ? v.toLocaleString("en-US") : v}
      {unit ? " " + unit : ""}
    </bdi>
  );
}
function CTA({
  label,
  tier,
  ...props
}: Props & { label: string; tier: string }) {
  return (
    <a
      className="founder-cta"
      href={buildWhatsAppHref({
        ...props,
        locale: "ar",
        tierName: tier,
        buyoutMode:
          tier === "White-Label"
            ? "agency"
            : tier === "Single Company"
              ? "single"
              : undefined,
      })}
      target="_blank"
      rel="noopener noreferrer"
    >
      {label}
      <ArrowUpRight size={16} />
    </a>
  );
}
import {
  ImagePlus,
  LockKeyhole,
  Mic,
  Users,
  Code2,
  ChevronDown,
} from "lucide-react";

import { parseFounderSections } from "../copy/parse-founder";

export const founder: Record<string, string> = Object.fromEntries(
  parseFounderSections(raw),
);
function getCopy(name: string): string {
  const value = founder[name];
  if (value === undefined) throw new Error("Missing founder copy: " + name);
  return value;
}
const googleUrl = "https://docs.cloud.google.com/free/docs/free-cloud-features";
const policyUrl = "https://business.whatsapp.com/policy";
const repoUrl =
  "https://github.com/imMamdouhaboammar/whatsapp-agent/blob/main/docs/IMPLEMENTATION_STATUS.md";

function MemeSlot() {
  return (
    <span className="meme-slot" aria-label="مكان الميم">
      <span className="meme-art">
        <ImagePlus size={26} />
        <span>مكان الميم</span>
      </span>
      <span className="meme-caption">
        لما العميل يرجعلك بعد أسبوع والبوت يقوله «أهلاً بحضرتك، أول مرة تتعامل
        معانا؟»
      </span>
    </span>
  );
}
function decorate(children: ReactNode): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child === "string") {
      return child
        .split(/(\[MEME_SLOT\]|\d[\d,.]*(?:\s?(?:%|\$|ج\.م|ر\.س))?)/g)
        .map((part, j) =>
          part === "[MEME_SLOT]" ? (
            <span className="meme-inline" key={j}>
              <MemeSlot />
            </span>
          ) : /^\d/.test(part) ? (
            <bdi className="tabular-nums" dir="ltr" key={j}>
              {part}
            </bdi>
          ) : (
            part
          ),
        );
    }
    if (
      isValidElement<{ children?: ReactNode }>(child) &&
      child.props.children
    ) {
      return cloneElement(
        child as ReactElement<{ children?: ReactNode }>,
        {},
        decorate(child.props.children),
      );
    }
    return child;
  });
}
function Markdown({
  text,
  heading = false,
}: {
  text: string;
  heading?: boolean;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        p: ({ children }) =>
          heading ? <h2>{decorate(children)}</h2> : <p>{decorate(children)}</p>,
        li: ({ children }) => <li>{decorate(children)}</li>,
        a: ({ children, href }) => (
          <a href={href} target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        ),
      }}
    >
      {text}
    </ReactMarkdown>
  );
}
function Chapter({
  name,
  className = "",
  title = true,
}: {
  name: string;
  className?: string;
  title?: boolean;
}) {
  const text = getCopy(name);
  if (!title)
    return (
      <div data-copy={name} className={"copy " + className}>
        <Markdown text={text} />
      </div>
    );
  const pos = text.indexOf("\n\n");
  const head = pos < 0 ? text : text.slice(0, pos);
  const rest = pos < 0 ? "" : text.slice(pos + 2);
  return (
    <div data-copy={name} className={"copy " + className}>
      <Markdown text={head} heading />
      {rest && <Markdown text={rest} />}
    </div>
  );
}
function ReviewNote({ children }: { children: ReactNode }) {
  return <aside className="review-note">{children}</aside>;
}
function GoogleNote() {
  return (
    <ReviewNote>
      <strong>تحديث مهم قبل ما نحسب تكلفة الـ AI:</strong> من 16 نوفمبر 2026،
      Google استبعدت Vertex AI من رصيد التجربة العام للحسابات الجديدة أو اللي
      اترقّت بعد التاريخ ده. عشان كدا منقدرش نوعدك إن أول 90 يوم بـ 0$. بنراجع أي
      عرض منفصل متاح على حسابك معاك.{" "}
      <a href={googleUrl} target="_blank" rel="noreferrer">
        راجع شروط Google نفسها ↗
      </a>
    </ReviewNote>
  );
}
function CapabilityNote() {
  return (
    <ReviewNote>
      خلينا واضحين: الإرسال الاستباقي والحملات محتاجين ربط رسمي واختبار وموافقة
      مسبقة من العميل وقوالب معتمدة، ومش كل إمكانيات الإرسال شغالة تلقائيًا في
      النسخة الحالية. <a href={repoUrl}>شوف حالة التطوير ↗</a>
    </ReviewNote>
  );
}
function Partner({ props }: { props: Props }) {
  const [referrals, setReferrals] = useState(10);
  return (
    <section className="partner-section">
      <div className="narrow">
        <Users size={28} />
        <Chapter name="partner" />
      </div>
      <div className="partner-calc">
        <label htmlFor="referrals">
          لو رشحت كام عميل؟ <N v={referrals} />
        </label>
        <input
          id="referrals"
          type="range"
          min="1"
          max="50"
          value={referrals}
          dir="ltr"
          onChange={(e) => setReferrals(+e.target.value)}
        />
        <div className="partner-figures">
          <div>
            <small>مكافآت أول دفعة</small>
            <strong>
              <N v={referrals * 3000} unit="ج.م" />
            </strong>
          </div>
          <div>
            <small>كل شهر لو العملاء مكملين في الصيانة</small>
            <strong>
              <N v={referrals * 300} unit="ج.م" />
            </strong>
          </div>
          <div>
            <small>لو كلهم كملوا 12 شهر مدفوعين</small>
            <strong>
              <N v={referrals * 300 * 12} unit="ج.م" />
            </strong>
          </div>
        </div>
        <small>
          دي حسبة على عدد العملاء اللي اتعاقدوا ودفعوا فعلاً، مش وعد بمبلغ ثابت
        </small>
      </div>
      <div className="narrow partner-end">
        <CTA
          {...props}
          label={getCopy("partnercta")}
          tier="Fable Partner Program"
        />
      </div>
    </section>
  );
}
function FounderFaq() {
  return (
    <section id="faq" className="narrow">
      <Chapter name="faq" />
      {Array.from({ length: 8 }, (_, j) => {
        const name = "q" + (j + 1);
        const [q, ...rest] = getCopy(name).split("\n");
        return (
          <details key={name} data-copy={name}>
            <summary>
              {(q ?? "").replace(/^\*\*|\*\*$/g, "")}
              <ChevronDown size={18} />
            </summary>
            <div className="copy faq-body">
              <Markdown text={rest.join("\n")} />
              {j === 1 && <GoogleNote />}
              {j === 2 && (
                <ReviewNote>
                  الربط الرسمي برضه عليه سياسات إرسال، والربط غير الرسمي ممكن
                  يتقيّد حتى لو ملتزم بمعدل الرسايل.{" "}
                  <a href={policyUrl}>سياسات واتساب ↗</a>
                </ReviewNote>
              )}
              {j === 4 && (
                <ReviewNote>
                  نسبة 80% مثال للهدف اللي هنقيس عليه في شغلك، مش نتيجة مضمونة.
                </ReviewNote>
              )}
              {j === 6 && (
                <ReviewNote>
                  التخزين على جهازك، لكن واتساب والـ AI Provider وأي تكامل
                  بتفعّله بيستقبلوا البيانات اللازمة للخدمة.
                </ReviewNote>
              )}
            </div>
          </details>
        );
      })}
    </section>
  );
}
export function FounderPricing(props: Props) {
  const [agency, setAgency] = useState(false);
  const market = MARKETS[props.marketId];
  const c = { unit: market.currencySymbol.ar, picks: ["لشركتك", "لوكالتك"] };
  const p = {
    monthly: market.partnership.monthlyRetainer,
    flex: market.flexible.monthlyRetainer,
    agency: market.buyout.agencyMin,
    min: market.buyout.singleMin,
    max: market.buyout.singleMax,
    annual: market.partnership.total12MonthCost,
    flexAnnual: market.flexible.total12MonthCost,
    saving: market.partnership.savingsVsFlexible,
  };
  return (
    <section id="pricing" className="founder-prices">
      <div className="head">
        <Chapter name="pricing" />
        <MarketToggle
          marketId={props.marketId}
          onMarketChange={props.onMarketChange}
          locale="ar"
        />
      </div>
      <p>
        الرقم الكبير في كل باقة على حسب البلد اللي اخترتها.. وسيبنا تفاصيل أسعار
        البلدين قدامك زي ما هي
      </p>
      <div className="plans founder-grid">
        {[1, 2, 3].map((n) => {
          const summary =
            n === 1 ? p.monthly : n === 2 ? p.flex : agency ? p.agency : p.min;
          const label = getCopy("plan" + n + "cta");
          const title = getCopy("plan" + n).split("\n\n")[0] ?? "";
          const rest = getCopy("plan" + n)
            .slice(title.length)
            .trim();
          return (
            <article
              key={n}
              className={n === 1 ? "chosen" : ""}
              data-copy={"plan" + n}
            >
              <h3>{title.replace(/^\*\*|\*\*$/g, "")}</h3>
              {n === 3 && (
                <div className="switch" aria-label="عايز الترخيص لمين؟">
                  {c.picks.map((name, j) => (
                    <button
                      key={name}
                      aria-pressed={agency === !!j}
                      onClick={() => setAgency(!!j)}
                    >
                      {name}
                    </button>
                  ))}
                </div>
              )}
              <div className="price-sticky">
                <strong>
                  <N
                    v={
                      n === 3 && !agency
                        ? p.min.toLocaleString("en-US") +
                          " – " +
                          p.max.toLocaleString("en-US")
                        : summary
                    }
                    unit={c.unit}
                  />
                </strong>
                <span>
                  {n < 3
                    ? "/ شهر"
                    : agency
                      ? "يبدأ من · مرة واحدة"
                      : "مرة واحدة"}
                </span>
                {n < 3 && (
                  <small>
                    السنة كلها:{" "}
                    <N v={n === 1 ? p.annual : p.flexAnnual} unit={c.unit} />
                  </small>
                )}
                {n === 1 && (
                  <small className="green">
                    توفير <N v={p.saving} unit={c.unit} /> قدام باقة المرونة
                    خلال سنة
                  </small>
                )}
              </div>
              <div className="copy plan-copy">
                <Markdown text={rest} />
              </div>
              <CTA
                {...props}
                label={label}
                tier={
                  n === 3
                    ? agency
                      ? "White-Label"
                      : "Single Company"
                    : n === 1
                      ? "Partnership"
                      : "Flexible"
                }
              />
            </article>
          );
        })}
      </div>
      <div className="copy google-box" data-copy="google">
        <Markdown text={getCopy("google")} />
        <GoogleNote />
      </div>
    </section>
  );
}
export function FounderPage({
  props,
  calculator,
  comparison,
}: {
  props: Props;
  calculator: ReactNode;
  comparison: ReactNode;
}) {
  const c = {
    demo: "تعالى نجربه على شغلك",
    free: "10 دقايق نجرب فيها شات من عندك.. من غير ما نربط رقمك",
  };
  const [h, sub] = getCopy("hero").split("\n\n");
  return (
    <div className="founder-page">
      <div className="preview-notice">
        نسخة مراجعة المحتوى قبل النشر ·{" "}
        <a href="#review">ملاحظات على تفاصيل التشغيل والعرض</a>
      </div>
      <section className="founder-hero">
        <div data-copy="hero">
          <span className="hero-brand">Fable WhatsApp Agent</span>
          <h1>{decorate(h)}</h1>
          <p className="hero-sub">{sub}</p>
          <div className="hero-actions">
            <a href="#story" className="founder-cta">
              تعال احكيلك
            </a>
            <a href="#calculator" className="under">
              تعالى نحسبها
            </a>
          </div>
        </div>
        <div className="hero-receipt">
          <span>فاتورة شهرية ممكن توصل لـ</span>
          <strong className="receipt-price" dir="ltr">
            1,000$
          </strong>
          <div className="receipt-line">
            <span>اشتراك الباقة</span>
            <span>+</span>
          </div>
          <div className="receipt-line">
            <span>عدد الموظفين والعملاء</span>
            <span>+</span>
          </div>
          <div className="receipt-line">
            <span>استهلاك الـ AI ورسوم الرسايل</span>
            <span>+</span>
          </div>
          <small>مثال تقديري، حسب الباقة وحجم الاستخدام</small>
          <a className="under" href="#calculator">
            شوف الفاتورة بند بند ↓
          </a>
        </div>
      </section>
      <section id="story" className="story-editorial narrow">
        <Chapter name="story" title={false} />
      </section>
      <section className="section-rule">
        <Chapter
          name="problems"
          className="narrow section-intro"
          title={false}
        />
        <div className="two-up">
          <article>
            <Chapter name="costs" />
          </article>
          <article>
            <LockKeyhole size={26} />
            <Chapter name="privacy" />
            <ReviewNote>
              تخزين المحادثات على جهازك؛ الخدمات الخارجية اللي بتربطها هتستقبل
              البيانات اللي محتاجاها للرد.
            </ReviewNote>
          </article>
        </div>
        {calculator}
      </section>
      <section className="section-rule">
        <Chapter name="intelligence" className="narrow scenario-list" />
        <div className="demo-band">
          <div>
            <h2>طيب ما تيجي نجرب الـ Agent هيعمل إيه؟</h2>
            <p>
              اختار موقف من التلاتة دول وشوف الرد اللي ممكن يجهزه Fable. تقدر
              تعدّله بإيدك كمان
            </p>
            <CTA {...props} label={c.demo} tier="Demo" />
            <small>{c.free}</small>
          </div>
          <FounderDemo />
        </div>
      </section>
      <section className="section-rule">
        <Chapter
          name="alternatives"
          className="narrow section-intro"
          title={false}
        />
        <div className="alternatives">
          {["alt1", "alt2", "alt3", "alt4"].map((name) => (
            <article key={name}>
              <Chapter name={name} />
            </article>
          ))}
        </div>
        <div className="conclusion">
          <Chapter name="conclusion" />
        </div>
      </section>
      {comparison}
      <section className="narrow section-rule">
        <Mic size={28} />
        <Chapter name="voice" />
      </section>
      <section className="section-rule">
        <Chapter name="campaigns" className="narrow" />
        <div className="narrow">
          <CapabilityNote />
        </div>
      </section>
      <section className="section-rule">
        <Chapter name="connect" className="narrow" />
        <div className="two-up">
          <article>
            <Chapter name="qr" />
          </article>
          <article>
            <Chapter name="api" />
          </article>
        </div>
        <div className="narrow">
          <Chapter name="connectend" title={false} />
          <ReviewNote>
            الربط الرسمي ممكن يتقيّد بسبب مخالفة سياسات Meta، والـ QR غير رسمي.
            الرسوم على حسب نوع الرسايل وطريقة الربط.{" "}
            <a href={policyUrl}>راجع سياسة واتساب ↗</a>
          </ReviewNote>
        </div>
      </section>
      <section className="section-rule">
        <div className="narrow">
          <Code2 size={28} />
          <Chapter name="engineering" />
        </div>
      </section>
      <Partner props={props} />
      <FounderFaq />
      <FounderPricing {...props} />
      <section id="review" className="narrow review-block">
        <h2>ملاحظات قبل نشر الصفحة</h2>
        <p>
          النص الرئيسي هنا هو نص المؤسس للمراجعة. تجربة الـ 1000$، ادعاءات
          الأداء والخصوصية، ومدة التجهيز ومزايا المقارنة محتاجة تتقاس على شغل
          العميل والعرض الفعلي. الترخيص التجاري الخاص وعمولات الشركاء حسب العقد.
          رصيد Google العام مش ضمان لتكلفة AI صفر.
        </p>
        <p>
          <a href={repoUrl}>حالة الإمكانيات في الريبو</a> ·{" "}
          <a href={googleUrl}>شروط Google</a> ·{" "}
          <a href={policyUrl}>سياسات واتساب</a>
        </p>
      </section>
    </div>
  );
}

function FounderDemo() {
  const [n, choose] = useState(0),
    [editing, edit] = useState(false);
  const scenes = [
    [
      "عميل سأل على كورس",
      "أنا كنت عايز جروب بعد الشغل.. لو فتحتوا دفعة الساعة 8 كلمني أول الشهر",
      "أول الشهر جه.. والتيم راجع موافقة العميل قبل المتابعة",
      "يا كريم مساء الخير، فتحنا جروب الساعة 8 زي ما كنت طالب.. تحب الأحد والتلات ولا السبت والاتنين؟",
    ],
    [
      "عميل بعت فويس",
      "بص أنا كنت عايز واحدة أجربها الأول.. آه ونسيت أقولك لو عجبتنا هناخد 50 للمكتب",
      "الـ Agent فهم إن ده طلب عينة وفيه فرصة بيع 50 قطعة",
      "تمام يا فندم، ممكن أجهز لحضرتك سعر الـ 50 قطعة مع تفاصيل العينة.. التوصيل هيكون فين؟",
    ],
    [
      "عميل بيفاوض على السعر",
      "أحمد قالي امبارح لو هاخد 3 تحسبولي اتنين.. أحوّل كام؟",
      "الخصم ده مش موجود في الكتالوج.. التيم محتاج يراجعه الأول",
      "ثانية واحدة بس أتأكد لحضرتك من العرض اللي أحمد قالك عليه عشان متحوّلش مبلغ غلط",
    ],
  ];
  const [title, msg, note, reply] = scenes[n] ?? scenes[0]!;
  return (
    <div id="demo" className="demo-chat">
      <div className="switch">
        {["عميل قديم", "فويس نوت", "عميل عايز خصم"].map((s, j) => (
          <button
            key={s}
            aria-pressed={n === j}
            onClick={() => {
              choose(j);
              edit(false);
            }}
          >
            {s}
          </button>
        ))}
      </div>
      <div className="chat-window">
        <div className="chat-head">
          <strong>{title}</strong>
          <small>شات للتجربة</small>
        </div>
        <div className="chat-in">{msg}</div>
        <small>{note}</small>
        <div className="chat-out">
          <strong>ده الرد اللي جهزه للتيم</strong>
          {editing ? (
            <textarea
              key={n}
              rows={4}
              aria-label="عدّل الرد"
              defaultValue={reply}
            />
          ) : (
            <p>{reply}</p>
          )}
        </div>
        {editing ? (
          <small>
            اكتب الرد براحتك.. دي تجربة ومفيش حاجة هتتبعت لعميل حقيقي
          </small>
        ) : (
          <button className="under" onClick={() => edit(true)}>
            عايز تعدّل الرد؟ جرّب
          </button>
        )}
      </div>
    </div>
  );
}
