import { lazy, Suspense, useEffect, useState, type ComponentType } from 'react';
import { parsePublicRoute, type PublicRoute } from './marketing/routing';
import { MARKETING_PAGES_ENABLED } from './marketing/enabled';
import { PublicBookingManagePage, PublicBookingPage, PublicWaitlistPage } from './components/PublicBookingPage';
import { SetupWizardGate } from './components/SetupWizardGate';

// #265: the seller's funnel and landing pages load only in builds that opt in
// (VITE_MARKETING_PAGES=1); with the flag off this import is dropped.
// The flag is read inline (not through MARKETING_PAGES_ENABLED) so the bundler
// sees a literal comparison and drops the import when the flag is off.
const LazyMarketingPage: ComponentType<{ route: PublicRoute }> | null = import.meta.env.VITE_MARKETING_PAGES === '1'
  ? lazy(() => import('./marketing/MarketingPage').then((m) => ({ default: m.MarketingPage })))
  : null;

// For SSR environments (e.g. tests using renderToStaticMarkup in Node/Vite SSR):
let SsrDashboardCockpit: ComponentType | null = null;
if (typeof window === 'undefined') {
  try {
    const mod = await import('./components/DashboardCockpit');
    SsrDashboardCockpit = mod.DashboardCockpit;
  } catch {
    // browser or client bundling ignores this
  }
}

// Client-side lazy-loaded cockpit so marketing & lead-funnel chunks stay lightweight (< 80 kB)
const LazyDashboardCockpit = lazy(() =>
  import('./components/DashboardCockpit').then((m) => ({ default: m.DashboardCockpit }))
);

export function App({ initialPath, marketingPages }: { initialPath?: string; marketingPages?: ComponentType<{ route: PublicRoute }> } = {}) {
  // #265: a test or a marketing build can supply the marketing renderer; the
  // default product build has none, so /start and /lp/* fall through to the dashboard.
  const marketingEnabled = Boolean(marketingPages) || MARKETING_PAGES_ENABLED;
  const [publicRoute, setPublicRoute] = useState<PublicRoute | null>(() => parsePublicRoute(initialPath, { marketing: marketingEnabled }));

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onPopState = () => {
      setPublicRoute(parsePublicRoute(undefined, { marketing: marketingEnabled }));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [marketingEnabled]);

  const Marketing = marketingPages ?? LazyMarketingPage;
  if (Marketing && (publicRoute?.type === 'funnel' || publicRoute?.type === 'landing')) {
    return <Suspense fallback={null}><Marketing route={publicRoute} /></Suspense>;
  }

  if (publicRoute?.type === 'booking') {
    return <PublicBookingPage slug={publicRoute.slug} />;
  }

  if (publicRoute?.type === 'booking-manage') {
    return <PublicBookingManagePage token={publicRoute.token} />;
  }

  if (publicRoute?.type === 'booking-waitlist') {
    return <PublicWaitlistPage token={publicRoute.token} />;
  }

  if (typeof window === 'undefined' && SsrDashboardCockpit) {
    return <SsrDashboardCockpit />;
  }

  return (
    <Suspense
      fallback={
        <div
          className="wa-owner-loading"
          style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
        >
          <p>جارٍ تحميل لوحة التحكم...</p>
        </div>
      }
    >
      <LazyDashboardCockpit />
      <SetupWizardGate />
    </Suspense>
  );
}

export default App;
