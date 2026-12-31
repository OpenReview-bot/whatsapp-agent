/**
 * #901 part 4: Meta's Embedded Signup popup, following Meta's implementation guide: load the
 * JavaScript SDK, call FB.login with the configuration ID and a code response, and read the
 * WhatsApp Business account and phone number IDs from the WA_EMBEDDED_SIGNUP message that the
 * facebook.com window posts. The code lives about 30 seconds, so the caller sends it on at once.
 */

interface FacebookLoginResponse { authResponse?: { code?: string } | null }
interface FacebookSdk {
  init(options: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }): void;
  login(callback: (response: FacebookLoginResponse) => void, options: Record<string, unknown>): void;
}
declare global {
  interface Window { FB?: FacebookSdk; fbAsyncInit?: () => void }
}

export const FACEBOOK_SDK_URL = 'https://connect.facebook.net/en_US/sdk.js';
/** The facebook.com origins Meta's signup window posts from. */
export const SIGNUP_ORIGINS: readonly string[] = ['https://www.facebook.com', 'https://web.facebook.com', 'https://business.facebook.com'];

export type SignupMessage =
  | { kind: 'finish'; wabaId: string; phoneNumberId: string; coexistence: boolean }
  | { kind: 'cancel'; step?: string }
  | { kind: 'error'; message?: string };

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** A WA_EMBEDDED_SIGNUP message from a facebook.com window, or undefined for anything else. */
export function parseSignupMessage(origin: string, raw: unknown): SignupMessage | undefined {
  let host: string;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:') return undefined;
    host = url.hostname;
  } catch {
    return undefined;
  }
  if (host !== 'facebook.com' && !host.endsWith('.facebook.com')) return undefined;
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return undefined; }
  }
  if (!isObject(parsed) || parsed.type !== 'WA_EMBEDDED_SIGNUP') return undefined;
  const data = isObject(parsed.data) ? parsed.data : {};
  const event = text(parsed.event) ?? '';
  if (event === 'FINISH' || event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING') {
    const wabaId = text(data.waba_id);
    const phoneNumberId = text(data.phone_number_id);
    if (!wabaId || !phoneNumberId) return { kind: 'error', message: 'Meta finished without the account and number IDs' };
    return { kind: 'finish', wabaId, phoneNumberId, coexistence: event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' };
  }
  if (event === 'CANCEL') return { kind: 'cancel', ...(text(data.current_step) ? { step: text(data.current_step) } : {}) };
  if (event === 'ERROR') return { kind: 'error', ...(text(data.error_message) ? { message: text(data.error_message) } : {}) };
  return undefined;
}

let loading: Promise<FacebookSdk> | undefined;

/** Loads and initialises the SDK once per page. */
export function loadFacebookSdk(appId: string, version: string): Promise<FacebookSdk> {
  if (loading) return loading;
  loading = new Promise<FacebookSdk>((resolve, reject) => {
    window.fbAsyncInit = () => {
      const sdk = window.FB;
      if (!sdk) { reject(new Error('Meta SDK did not load')); return; }
      sdk.init({ appId, autoLogAppEvents: true, xfbml: true, version });
      resolve(sdk);
    };
    const script = document.createElement('script');
    script.src = FACEBOOK_SDK_URL;
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.addEventListener('error', () => { loading = undefined; reject(new Error('Meta SDK could not be loaded')); }, { once: true });
    document.body.append(script);
  });
  return loading;
}

/** Opens the popup and resolves with the code and the IDs, or with why it stopped. */
export function runEmbeddedSignup(sdk: FacebookSdk, configId: string): Promise<
  { ok: true; code: string; wabaId: string; phoneNumberId: string } | { ok: false; reason: 'cancelled' | 'error'; message?: string }
> {
  return new Promise((resolve) => {
    let ids: { wabaId: string; phoneNumberId: string } | undefined;
    let code: string | undefined;
    let done = false;
    const finish = (result: Awaited<ReturnType<typeof runEmbeddedSignup>>) => {
      if (done) return;
      done = true;
      window.removeEventListener('message', onMessage);
      resolve(result);
    };
    const settle = () => { if (ids && code) finish({ ok: true, code, ...ids }); };
    function onMessage(event: MessageEvent) {
      // Only Meta's own windows may report the result; every other sender is ignored here.
      if (!SIGNUP_ORIGINS.includes(event.origin)) return;
      const message = parseSignupMessage(event.origin, event.data);
      if (!message) return;
      if (message.kind === 'finish') { ids = { wabaId: message.wabaId, phoneNumberId: message.phoneNumberId }; settle(); }
      else if (message.kind === 'cancel') finish({ ok: false, reason: 'cancelled' });
      else finish({ ok: false, reason: 'error', ...(message.message ? { message: message.message } : {}) });
    }
    window.addEventListener('message', onMessage);
    sdk.login((response) => {
      code = response.authResponse?.code ?? undefined;
      if (!code) { finish({ ok: false, reason: 'cancelled' }); return; }
      settle();
      // The message usually arrives first; give a late one a few seconds before giving up.
      window.setTimeout(() => finish({ ok: false, reason: 'error', message: 'Meta did not report which number was chosen' }), 10_000);
    }, { config_id: configId, response_type: 'code', override_default_response_type: true, extras: { setup: {} } });
  });
}
