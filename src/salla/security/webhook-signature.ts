/**
 * Salla webhook authentication (docs/salla/02 §3, checked against docs.salla.dev).
 *
 * Salla names the security strategy in `X-Salla-Security-Strategy` and, for the `Signature`
 * strategy (the default for partner apps), sends a 64 character SHA-256 hex digest of the request
 * body in `X-Salla-Signature`. The digest is an HMAC-SHA256 under the app's webhook secret,
 * computed here over the raw body text before any JSON parsing, and compared in constant time by
 * the shared store-webhook verifier. The token strategy is refused: it proves nothing about the
 * body, so a replayed or altered delivery could not be told apart.
 */
import { verifyStoreWebhookSignature } from '../../sales/store-webhooks';

export const SALLA_SIGNATURE_HEADER = 'x-salla-signature';
export const SALLA_STRATEGY_HEADER = 'x-salla-security-strategy';

export type SallaSignatureError = 'missing_signature' | 'invalid_signature' | 'unsupported_strategy';
export type SallaSignatureResult = { ok: true } | { ok: false; error: SallaSignatureError };

type HeaderReader = (name: string) => string | undefined;

export function verifySallaWebhook(header: HeaderReader, rawBody: string, webhookSecret: string): SallaSignatureResult {
  const strategy = header(SALLA_STRATEGY_HEADER)?.trim().toLowerCase();
  if (strategy && strategy !== 'signature') return { ok: false, error: 'unsupported_strategy' };
  const signature = header(SALLA_SIGNATURE_HEADER)?.trim();
  if (!signature) return { ok: false, error: 'missing_signature' };
  return verifyStoreWebhookSignature(webhookSecret, rawBody, signature, 'hex')
    ? { ok: true }
    : { ok: false, error: 'invalid_signature' };
}
