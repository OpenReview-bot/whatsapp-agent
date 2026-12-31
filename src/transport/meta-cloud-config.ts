/**
 * #901 part 3: the Meta Cloud settings the runtime, the doctor and template sync start from.
 *
 * Environment variables come first, as before. When no access token is set there and Embedded
 * Signup has saved a registered number in the data directory, its phone number ID, business
 * account ID and business token fill the gaps, so a number connected from the cockpit needs no
 * hand-copied token. The app secret and the webhook verify token still come from the
 * environment. A saved number that still needs its PIN is not used.
 */
import { resolveMcpSecretBox, type McpSecretBox } from '../mcp/mcp-secret-box';
import { openMetaCloudConnection, readMetaCloudConnection } from './meta-cloud-connection-store';
import { DEFAULT_GRAPH_VERSION } from './meta-embedded-signup-config';
import type { MetaCloudApiConfig } from './meta-cloud-types';

type Env = Readonly<Record<string, string | undefined>>;

export type MetaCloudConfigSource = 'environment' | 'embedded_signup';

export interface ResolvedMetaCloudConfig {
  config: MetaCloudApiConfig & { businessAccountId: string };
  source: MetaCloudConfigSource;
}

/** The environment variables a registered Embedded Signup number stands in for. */
export const EMBEDDED_SIGNUP_FIELDS = [
  'META_CLOUD_GRAPH_VERSION', 'META_CLOUD_PHONE_NUMBER_ID', 'META_CLOUD_BUSINESS_ACCOUNT_ID', 'META_CLOUD_ACCESS_TOKEN',
] as const;

const read = (env: Env, name: string) => env[name]?.trim() ?? '';

/** The Meta Cloud settings; `secretBox` is resolved only when a saved connection has to be opened. */
export function resolveMetaCloudConfig(options: {
  env?: Env;
  dataDir?: string;
  secretBox?: () => McpSecretBox;
} = {}): ResolvedMetaCloudConfig {
  const env = options.env ?? process.env;
  const fromEnv = {
    graphVersion: read(env, 'META_CLOUD_GRAPH_VERSION'),
    phoneNumberId: read(env, 'META_CLOUD_PHONE_NUMBER_ID'),
    businessAccountId: read(env, 'META_CLOUD_BUSINESS_ACCOUNT_ID'),
    accessToken: read(env, 'META_CLOUD_ACCESS_TOKEN'),
    appSecret: read(env, 'META_CLOUD_APP_SECRET'),
    webhookVerifyToken: read(env, 'META_CLOUD_VERIFY_TOKEN'),
  };
  const dataDir = options.dataDir?.trim();
  if (fromEnv.accessToken || !dataDir || dataDir === ':memory:') return { config: fromEnv, source: 'environment' };
  // Read the unsealed part first, so an install that never used Embedded Signup creates no vault key.
  const status = readMetaCloudConnection(dataDir);
  if (!status || status.registration === 'needs_pin') return { config: fromEnv, source: 'environment' };
  const box = options.secretBox ?? (() => resolveMcpSecretBox({ env, dataDir }));
  let saved: ReturnType<typeof openMetaCloudConnection>;
  try {
    saved = openMetaCloudConnection(dataDir, box());
  } catch {
    // A key that no longer opens the saved token leaves the settings as the environment gave them,
    // so startup reports the missing token instead of failing on a decryption error.
    return { config: fromEnv, source: 'environment' };
  }
  if (!saved) return { config: fromEnv, source: 'environment' };
  // An ID left in the environment for another number must not be paired with this number's token.
  const { phoneNumberId, wabaId } = saved.connection;
  if ((fromEnv.phoneNumberId && fromEnv.phoneNumberId !== phoneNumberId)
    || (fromEnv.businessAccountId && fromEnv.businessAccountId !== wabaId)) {
    return { config: fromEnv, source: 'environment' };
  }
  return {
    source: 'embedded_signup',
    config: {
      ...fromEnv,
      graphVersion: fromEnv.graphVersion || DEFAULT_GRAPH_VERSION,
      phoneNumberId,
      businessAccountId: wabaId,
      accessToken: saved.accessToken,
    },
  };
}
