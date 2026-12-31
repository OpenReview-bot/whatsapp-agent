/**
 * #901: settings for Meta Embedded Signup, the popup that lets an owner connect a Meta Cloud
 * number from the cockpit instead of pasting tokens by hand.
 *
 * It runs under the operator's own Meta app, so nothing here ships a default app: the app ID,
 * the Embedded Signup configuration ID and the app secret all come from the environment, and the
 * feature stays off until `META_EMBEDDED_SIGNUP_ENABLED=1` is set and all three are present.
 * Status reads never echo a secret, only which settings are still missing.
 */

export const META_EMBEDDED_SIGNUP_FLAG_ENV = 'META_EMBEDDED_SIGNUP_ENABLED';
export const META_APP_ID_ENV = 'META_APP_ID';
export const META_EMBEDDED_SIGNUP_CONFIG_ID_ENV = 'META_EMBEDDED_SIGNUP_CONFIG_ID';
/** The app secret is the same one Meta uses to sign webhooks, so it is shared with the transport. */
export const META_APP_SECRET_ENV = 'META_CLOUD_APP_SECRET';
export const META_GRAPH_VERSION_ENV = 'META_CLOUD_GRAPH_VERSION';
export const DEFAULT_GRAPH_VERSION = 'v21.0';

const NUMERIC_ID = /^\d{5,32}$/;
const GRAPH_VERSION = /^v\d{1,2}[.]\d{1,2}$/;

export interface EmbeddedSignupConfig {
  appId: string;
  configId: string;
  appSecret: string;
  graphVersion: string;
}

export type EmbeddedSignupStatus =
  | { state: 'off' }
  | { state: 'incomplete'; missing: string[] }
  | { state: 'ready'; config: EmbeddedSignupConfig };

/** What the cockpit may see: whether the button can show, and the public IDs the popup needs. */
export interface EmbeddedSignupPublicStatus {
  state: EmbeddedSignupStatus['state'];
  missing?: string[];
  appId?: string;
  configId?: string;
  graphVersion?: string;
}

type Env = Readonly<Record<string, string | undefined>>;

function flagOn(raw: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((raw ?? '').trim().toLowerCase());
}

function readNumeric(env: Env, name: string, missing: string[]): string {
  const value = env[name]?.trim() ?? '';
  if (!NUMERIC_ID.test(value)) missing.push(name);
  return value;
}

/** Reads the Embedded Signup settings. Off unless the flag is on; incomplete names what is absent or malformed. */
export function resolveEmbeddedSignupConfig(env: Env = process.env): EmbeddedSignupStatus {
  if (!flagOn(env[META_EMBEDDED_SIGNUP_FLAG_ENV])) return { state: 'off' };
  const missing: string[] = [];
  const appId = readNumeric(env, META_APP_ID_ENV, missing);
  const configId = readNumeric(env, META_EMBEDDED_SIGNUP_CONFIG_ID_ENV, missing);
  const appSecret = env[META_APP_SECRET_ENV]?.trim() ?? '';
  if (appSecret.length < 16) missing.push(META_APP_SECRET_ENV);
  const graphVersion = env[META_GRAPH_VERSION_ENV]?.trim() || DEFAULT_GRAPH_VERSION;
  if (!GRAPH_VERSION.test(graphVersion)) missing.push(META_GRAPH_VERSION_ENV);
  if (missing.length > 0) return { state: 'incomplete', missing };
  return { state: 'ready', config: { appId, configId, appSecret, graphVersion } };
}

/** The status without the app secret, safe for the cockpit and for logs. */
export function publicEmbeddedSignupStatus(status: EmbeddedSignupStatus): EmbeddedSignupPublicStatus {
  if (status.state === 'off') return { state: 'off' };
  if (status.state === 'incomplete') return { state: 'incomplete', missing: [...status.missing] };
  const { appId, configId, graphVersion } = status.config;
  return { state: 'ready', appId, configId, graphVersion };
}

/**
 * #901 part 4: the hosts the Embedded Signup popup needs in the cockpit's Content Security Policy.
 * Meta's flow loads its JavaScript SDK from connect.facebook.net and runs inside facebook.com
 * frames and windows. The dashboard allows them only while the feature is on; otherwise the
 * policy stays as strict as before.
 */
export function embeddedSignupCspSources(env: Env = process.env): { script: string[]; frame: string[]; connect: string[] } {
  if (resolveEmbeddedSignupConfig(env).state !== 'ready') return { script: [], frame: [], connect: [] };
  return {
    script: ['https://connect.facebook.net'],
    frame: ['https://www.facebook.com', 'https://web.facebook.com', 'https://business.facebook.com'],
    connect: ['https://connect.facebook.net', 'https://www.facebook.com', 'https://graph.facebook.com'],
  };
}
