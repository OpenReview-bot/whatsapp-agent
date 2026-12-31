import { explainFailedResponse, readBoundedResponseText } from './meta-cloud-errors';
import type { MetaErrorExplanation } from './meta-error';
import type { EmbeddedSignupConfig } from './meta-embedded-signup-config';

/**
 * #901: the server side of Meta Embedded Signup. After the owner finishes the popup, the cockpit
 * hands over the one-time code and the asset IDs the popup reported; this module turns them into
 * a working Meta Cloud connection:
 *
 * 1. exchange the code for a business token (app secret stays on the server),
 * 2. read the number to learn whether it is still on the WhatsApp Business app (coexistence),
 * 3. subscribe the app to the business account's webhooks,
 * 4. register the number for Cloud API, skipped for a coexistence number, which Meta says is
 *    already registered. Without a PIN the result says `needs_pin` rather than failing, because
 *    the code is spent by then and the owner should not have to repeat the popup.
 *
 * Every step fails closed with a typed error that names the step and never carries the code,
 * the token, the app secret or a provider body. The caller seals the returned token before it
 * is stored. Endpoints follow Meta's Embedded Signup and coexistence onboarding docs.
 */

export type EmbeddedSignupStep = 'input' | 'exchange' | 'lookup' | 'subscribe' | 'register';

export class EmbeddedSignupError extends Error {
  readonly metaError?: MetaErrorExplanation;
  constructor(
    readonly step: EmbeddedSignupStep,
    readonly code: 'invalid_input' | 'meta_failed' | 'unexpected_response',
    message: string,
    metaError?: MetaErrorExplanation,
  ) {
    super(message);
    this.name = 'EmbeddedSignupError';
    if (metaError) this.metaError = metaError;
  }
}

export interface EmbeddedSignupInput {
  /** The one-time code from the popup's login response. */
  code: string;
  /** From the popup's session-info event. */
  wabaId: string;
  phoneNumberId: string;
  /** Six-digit two-step verification PIN, needed only when the number is registered here. */
  pin?: string;
}

export interface EmbeddedSignupResult {
  wabaId: string;
  phoneNumberId: string;
  /** The number stays on the WhatsApp Business app too; it was not re-registered. */
  coexistence: boolean;
  /**
   * `needs_pin`: the code is spent and the token is good, but the number still has to be
   * registered with a six-digit PIN (see registerEmbeddedSignupNumber).
   */
  registration: 'registered' | 'skipped_coexistence' | 'needs_pin';
  displayPhoneNumber?: string;
  /** Business token for this install. Seal it before storing; never log it. */
  accessToken: string;
}

export interface EmbeddedSignupDeps {
  fetch: (input: string, init: RequestInit) => Promise<Response>;
}

const NUMERIC_ID = /^\d{5,32}$/;
const CODE = /^[A-Za-z0-9_\-.]{8,2048}$/;
const PIN = /^\d{6}$/;
const MAX_BODY_BYTES = 64 * 1024;

function validateInput(input: EmbeddedSignupInput): void {
  if (!CODE.test(input.code)) throw new EmbeddedSignupError('input', 'invalid_input', 'The signup code is missing or malformed');
  if (!NUMERIC_ID.test(input.wabaId)) throw new EmbeddedSignupError('input', 'invalid_input', 'The business account ID is missing or malformed');
  if (!NUMERIC_ID.test(input.phoneNumberId)) throw new EmbeddedSignupError('input', 'invalid_input', 'The phone number ID is missing or malformed');
  if (input.pin !== undefined && !PIN.test(input.pin)) throw new EmbeddedSignupError('input', 'invalid_input', 'The PIN must be six digits');
}

async function readJson(response: Response, step: EmbeddedSignupStep): Promise<Record<string, unknown>> {
  const text = await readBoundedResponseText(response, MAX_BODY_BYTES);
  try {
    const parsed: unknown = text === undefined ? undefined : JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return Object.fromEntries(Object.entries(parsed));
  } catch {
    // Falls through to the typed error below.
  }
  throw new EmbeddedSignupError(step, 'unexpected_response', `Meta answered the ${step} step with an unreadable body`);
}

async function call(deps: EmbeddedSignupDeps, step: EmbeddedSignupStep, url: string, init: RequestInit): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await deps.fetch(url, { ...init, redirect: 'error' });
  } catch {
    throw new EmbeddedSignupError(step, 'meta_failed', `Meta could not be reached for the ${step} step`);
  }
  if (!response.ok) {
    throw new EmbeddedSignupError(step, 'meta_failed', `Meta refused the ${step} step`, await explainFailedResponse(response));
  }
  return readJson(response, step);
}

function graph(config: EmbeddedSignupConfig, path: string): string {
  return `https://graph.facebook.com/${config.graphVersion}/${path}`;
}

async function exchangeCode(config: EmbeddedSignupConfig, code: string, deps: EmbeddedSignupDeps): Promise<string> {
  const params = new URLSearchParams({ client_id: config.appId, client_secret: config.appSecret, code });
  const body = await call(deps, 'exchange', `${graph(config, 'oauth/access_token')}?${params}`, { method: 'GET' });
  const token = body['access_token'];
  if (typeof token !== 'string' || token.length < 16) {
    throw new EmbeddedSignupError('exchange', 'unexpected_response', 'Meta returned no business token');
  }
  return token;
}

const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

/** Coexistence per Meta: `is_on_biz_app: true` on the number once it is linked to Cloud API. */
async function lookupNumber(config: EmbeddedSignupConfig, input: EmbeddedSignupInput, token: string, deps: EmbeddedSignupDeps) {
  const params = new URLSearchParams({ fields: 'is_on_biz_app,platform_type,display_phone_number' });
  const body = await call(deps, 'lookup', `${graph(config, encodeURIComponent(input.phoneNumberId))}?${params}`, { method: 'GET', headers: bearer(token) });
  const display = body['display_phone_number'];
  return { coexistence: body['is_on_biz_app'] === true, displayPhoneNumber: typeof display === 'string' ? display : undefined };
}

async function subscribeApp(config: EmbeddedSignupConfig, wabaId: string, token: string, deps: EmbeddedSignupDeps): Promise<void> {
  const body = await call(deps, 'subscribe', graph(config, `${encodeURIComponent(wabaId)}/subscribed_apps`), { method: 'POST', headers: bearer(token) });
  if (body['success'] !== true) throw new EmbeddedSignupError('subscribe', 'unexpected_response', 'Meta did not confirm the webhook subscription');
}

/** Registers a number for Cloud API with its two-step verification PIN. Not for coexistence numbers. */
export async function registerEmbeddedSignupNumber(
  config: EmbeddedSignupConfig,
  input: { phoneNumberId: string; pin: string; accessToken: string },
  deps: EmbeddedSignupDeps,
): Promise<void> {
  if (!NUMERIC_ID.test(input.phoneNumberId)) throw new EmbeddedSignupError('input', 'invalid_input', 'The phone number ID is missing or malformed');
  if (!PIN.test(input.pin)) throw new EmbeddedSignupError('input', 'invalid_input', 'The PIN must be six digits');
  const body = await call(deps, 'register', graph(config, `${encodeURIComponent(input.phoneNumberId)}/register`), {
    method: 'POST',
    headers: { ...bearer(input.accessToken), 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', pin: input.pin }),
  });
  if (body['success'] !== true) throw new EmbeddedSignupError('register', 'unexpected_response', 'Meta did not confirm the number registration');
}

/** Finishes Embedded Signup for one number. Throws EmbeddedSignupError at the first step that fails. */
export async function completeEmbeddedSignup(
  config: EmbeddedSignupConfig,
  input: EmbeddedSignupInput,
  deps: EmbeddedSignupDeps,
): Promise<EmbeddedSignupResult> {
  validateInput(input);
  const accessToken = await exchangeCode(config, input.code, deps);
  const { coexistence, displayPhoneNumber } = await lookupNumber(config, input, accessToken, deps);
  await subscribeApp(config, input.wabaId, accessToken, deps);
  const base = { wabaId: input.wabaId, phoneNumberId: input.phoneNumberId, coexistence, displayPhoneNumber, accessToken };
  if (coexistence) return { ...base, registration: 'skipped_coexistence' };
  if (input.pin === undefined) return { ...base, registration: 'needs_pin' };
  await registerEmbeddedSignupNumber(config, { phoneNumberId: input.phoneNumberId, pin: input.pin, accessToken }, deps);
  return { ...base, registration: 'registered' };
}
