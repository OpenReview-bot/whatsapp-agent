import { InteractiveLeadFunnel } from './lead-funnel/InteractiveLeadFunnel';
import { LandingPage } from './landing/LandingPage';
import { CLINICS_VERTICAL } from './landing/data/verticals/clinics';
import type { PublicRoute } from './routing';

/**
 * #265: the seller's public marketing surface (the /start funnel and /lp/*
 * landing pages). Loaded only by builds with VITE_MARKETING_PAGES=1.
 */
function WhatsAppIcon({ size = 22, className = '' }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
    </svg>
  );
}

export function MarketingPage({ route }: { route: PublicRoute }) {
  if (route.type === 'landing') return <LandingPage vertical={CLINICS_VERTICAL} />;
  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 flex flex-col justify-center px-4 py-8 sm:py-12">
      <div className="mx-auto w-full max-w-3xl space-y-6">
        <header className="flex items-center justify-between border-b border-slate-800 pb-4">
          <a
            href="/lp/clinics"
            className="flex items-center gap-2 text-sm font-bold text-white hover:text-emerald-400 transition"
          >
            <WhatsAppIcon size={22} className="text-emerald-400" />
            <span>WhatsApp Agent</span>
          </a>
          <span className="text-xs text-slate-400">تقييم تفاعلي فوري (16 خطوة)</span>
        </header>
        <InteractiveLeadFunnel />
      </div>
    </main>
  );
}
