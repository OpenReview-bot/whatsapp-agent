/**
 * Serves the merchant cockpit's built page (ui/merchant.html, built into ui/dist by `bun run build`)
 * from the Salla host: `/merchant/` and its hashed assets, with a strict content security policy.
 * Meta's Embedded Signup hosts are allowed only while that flow is set up, the same rule the
 * single-tenant cockpit follows (#901).
 */
import type { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import { embeddedSignupCspSources } from '../../transport/meta-embedded-signup-config';

type Env = Readonly<Record<string, string | undefined>>;

const list = (...values: string[]) => values.join(' ');

export function cockpitCsp(env?: Env): string {
  const meta = embeddedSignupCspSources(env);
  return [
    "default-src 'self'",
    `script-src ${list("'self'", ...meta.script)}`,
    `frame-src ${meta.frame.length > 0 ? list(...meta.frame) : "'none'"}`,
    `connect-src ${list("'self'", ...meta.connect)}`,
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

export function registerCockpitPages(app: Hono, options: { env?: Env; distDir?: string } = {}): void {
  const distDir = options.distDir ?? './ui/dist';
  app.use('/assets/*', async (c, next) => {
    await next();
    if (c.res.status === 200) c.header('Cache-Control', 'public, max-age=31536000, immutable');
  });
  app.use('/assets/*', serveStatic({ root: distDir }));
  app.all('/api/*', (c) => c.json({ error: 'not_found' }, 404));
  app.get('/merchant', (c) => c.redirect('/merchant/', 301));
  app.get('/merchant/*', async (c, next) => {
    c.header('Content-Security-Policy', cockpitCsp(options.env));
    c.header('Cache-Control', 'no-cache');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    return serveStatic({ path: `${distDir}/merchant.html` })(c, next);
  });
}
