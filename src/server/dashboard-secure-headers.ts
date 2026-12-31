/**
 * The dashboard's security headers. The Content Security Policy is strict by default; the hosts
 * Meta's Embedded Signup popup needs join it only while that feature is on (#901).
 */
import type { MiddlewareHandler } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { embeddedSignupCspSources } from '../transport/meta-embedded-signup-config';

export function dashboardSecureHeaders(env: Readonly<Record<string, string | undefined>> = process.env): MiddlewareHandler {
  const signupCsp = embeddedSignupCspSources(env);
  return secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", ...signupCsp.script],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
      mediaSrc: ["'self'", 'data:', 'blob:', 'https:'],
      fontSrc: ["'self'", 'data:'],
      connectSrc: ["'self'", ...signupCsp.connect],
      workerSrc: ["'self'", 'blob:'],
      objectSrc: ["'none'"],
      frameSrc: signupCsp.frame.length ? signupCsp.frame : ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'self'"],
      manifestSrc: ["'self'"],
    },
    xFrameOptions: 'DENY',
    referrerPolicy: 'no-referrer',
    // Keep existing cross-origin API compatibility and local HTTP development.
    strictTransportSecurity: false,
    crossOriginResourcePolicy: false,
    crossOriginOpenerPolicy: false,
    originAgentCluster: false,
  });
}
