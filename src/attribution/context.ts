import type { AttributionOrigin } from './types';

/**
 * #463: the line the agent reads. It names the platform, the campaign or ad, and when the
 * click was captured. The click id stays out of the conversation context: it identifies the
 * person's click, and the agent has no use for it.
 */
export function renderOriginLine(origin: AttributionOrigin | undefined, timeZone = 'UTC'): string | undefined {
  if (!origin) return undefined;
  const parts: string[] = [origin.platform];
  if (origin.utmCampaign) parts.push(`campaign="${origin.utmCampaign}"`);
  else if (origin.sourceId) parts.push(`ad=${origin.sourceId}`);
  if (origin.sourceType) parts.push(`type=${origin.sourceType}`);
  const captured = new Date(origin.capturedAt);
  if (Number.isFinite(captured.getTime())) {
    parts.push(`captured=${captured.toISOString().slice(0, 10)} ${timeZone}`);
  }
  return parts.join(' ');
}
