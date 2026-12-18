import { createMetaConversionsSender } from './meta-capi';
import type { ConversionSender } from './outbox';

/**
 * #463: the sender is only built when the owner's ad-account values are configured.
 * Anything missing means no sender at all, so conversions wait in the outbox as pending
 * rather than being sent to an endpoint nobody configured. The values are read from the
 * environment because that is where this runtime already keeps provider credentials; the
 * access token is never logged, echoed or returned.
 */
export const META_SENDER_ENV = {
  datasetId: 'WA_META_CAPI_DATASET_ID',
  accessToken: 'WA_META_CAPI_ACCESS_TOKEN',
  whatsappBusinessAccountId: 'WA_META_CAPI_WABA_ID',
  partnerAgent: 'WA_META_CAPI_PARTNER_AGENT',
} as const;

/** Anything with environment-shaped string values, so process.env can be passed straight in. */
export interface MetaSenderEnv {
  readonly [key: string]: string | undefined;
}

export function metaSenderFromEnv(env: MetaSenderEnv): ConversionSender | undefined {
  const datasetId = env[META_SENDER_ENV.datasetId]?.trim();
  const accessToken = env[META_SENDER_ENV.accessToken]?.trim();
  const whatsappBusinessAccountId = env[META_SENDER_ENV.whatsappBusinessAccountId]?.trim();
  if (!datasetId || !accessToken || !whatsappBusinessAccountId) return undefined;
  const partnerAgent = env[META_SENDER_ENV.partnerAgent]?.trim();
  return createMetaConversionsSender({
    datasetId,
    accessToken,
    whatsappBusinessAccountId,
    ...(partnerAgent ? { partnerAgent } : {}),
  });
}
