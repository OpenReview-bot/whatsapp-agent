export type PublicRoute =
  | { type: 'funnel' }
  | { type: 'landing'; vertical: string }
  | { type: 'booking'; slug: string }
  | { type: 'booking-manage'; token: string }
  | { type: 'booking-waitlist'; token: string };

export function parsePublicRoute(pathname?: string): PublicRoute | null {
  if (typeof window === 'undefined' && !pathname) return null;
  const path = pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '');
  if (!path) return null;
  if (path === '/start' || path === '/start/') {
    return { type: 'funnel' };
  }
  if (path.startsWith('/lp/')) {
    const raw = path.slice(4).replace(/\/$/, '') || 'clinics';
    return { type: 'landing', vertical: raw };
  }
  // #461 public booking: /book/<slug> and /book/manage/<token>. The manage
  // prefix wins over a slug literally named "manage" (reserved server-side).
  if (path.startsWith('/book/manage/')) {
    const token = path.slice('/book/manage/'.length).replace(/\/$/, '');
    return token ? { type: 'booking-manage', token } : null;
  }
  // #461 public waitlist: the signed claim link sent over WhatsApp.
  if (path.startsWith('/book/waitlist/')) {
    const token = path.slice('/book/waitlist/'.length).replace(/\/$/, '');
    return token ? { type: 'booking-waitlist', token } : null;
  }
  if (path.startsWith('/book/')) {
    const slug = path.slice(6).replace(/\/$/, '');
    return slug && !slug.includes('/') ? { type: 'booking', slug } : null;
  }
  return null;
}

export function isPublicMarketingRoute(pathname?: string): boolean {
  return parsePublicRoute(pathname) !== null;
}
