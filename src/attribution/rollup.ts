import type { AttributionOrigin } from './types';

/**
 * #463: what the attribution is for. A campaign row answers the owner's actual question -
 * which ad produced conversations, which of those became deals, and what they were worth -
 * and it says "unknown" out loud instead of folding missing values into a total.
 */

/** The deal fields the rollup reads; SalesDealState satisfies this. */
export interface AttributedDeal {
  chatId: string;
  stage: string;
  qualified?: boolean;
  valueCents?: number;
  currency?: string;
}

export interface CampaignRevenueRow {
  platform: string;
  /** The UTM campaign when the link carried one, otherwise the ad id, otherwise "(unlabelled)". */
  campaign: string;
  sourceId?: string;
  sourceType?: string;
  conversations: number;
  qualifiedConversations: number;
  wonConversations: number;
  /** Won deal value per currency. A deal with no currency lands in "unknown", never in a total. */
  revenueCents: Record<string, number>;
  /** Won deals that carried no value at all, counted rather than valued. */
  wonWithoutValue: number;
}

export interface CampaignRevenueReport {
  campaigns: CampaignRevenueRow[];
  /** Deals whose conversation has no attribution at all: the honest denominator. */
  unattributed: { conversations: number; wonConversations: number };
  /** Campaigns that produced conversations and not one qualified deal. */
  zeroQualifiedCampaigns: string[];
}

const QUALIFYING_STAGES = new Set(['value_framing', 'objection_handling', 'closing', 'post_sale']);
const WON_STAGE = 'post_sale';
const UNLABELLED = '(unlabelled)';
const UNKNOWN_CURRENCY = 'unknown';

const isQualified = (deal: AttributedDeal): boolean =>
  typeof deal.qualified === 'boolean' ? deal.qualified : QUALIFYING_STAGES.has(deal.stage);

function campaignLabel(origin: AttributionOrigin): string {
  const campaign = origin.utmCampaign?.trim();
  if (campaign && /^[\p{L}\p{N} _.:-]{1,80}$/u.test(campaign)) return campaign;
  return origin.sourceId && /^\d{1,30}$/.test(origin.sourceId) ? origin.sourceId : UNLABELLED;
}

export function campaignRevenue(
  deals: readonly AttributedDeal[],
  originOf: (chatId: string) => AttributionOrigin | undefined
): CampaignRevenueReport {
  const rows = new Map<string, CampaignRevenueRow>();
  const unattributed = { conversations: 0, wonConversations: 0 };
  // A conversation counts once. When a caller passes the same chat twice the later row wins,
  // because it is the newer state of that deal, and dropping it would understate the outcome.
  const latest = new Map<string, AttributedDeal>();
  for (const deal of deals) latest.set(deal.chatId, deal);

  for (const deal of latest.values()) {
    const origin = originOf(deal.chatId);
    const won = deal.stage === WON_STAGE;
    if (!origin) {
      unattributed.conversations += 1;
      if (won) unattributed.wonConversations += 1;
      continue;
    }
    const campaign = campaignLabel(origin);
    const key = `${origin.platform}\u0000${campaign}`;
    const row = rows.get(key) ?? {
      platform: origin.platform,
      campaign,
      ...(origin.sourceId && /^\d{1,30}$/.test(origin.sourceId) ? { sourceId: origin.sourceId } : {}),
      ...(origin.sourceType === 'ad' || origin.sourceType === 'post' ? { sourceType: origin.sourceType } : {}),
      conversations: 0,
      qualifiedConversations: 0,
      wonConversations: 0,
      revenueCents: {},
      wonWithoutValue: 0,
    };
    row.conversations += 1;
    if (isQualified(deal)) row.qualifiedConversations += 1;
    if (won) {
      row.wonConversations += 1;
      if (typeof deal.valueCents === 'number' && Number.isSafeInteger(deal.valueCents) && deal.valueCents >= 0) {
        const provided = deal.currency?.trim().toUpperCase();
        const currency = provided && /^[A-Z]{3}$/.test(provided) ? provided : UNKNOWN_CURRENCY;
        const sum = (row.revenueCents[currency] ?? 0) + deal.valueCents;
        if (!Number.isSafeInteger(sum)) throw new RangeError('Campaign value exceeds the reporting range');
        row.revenueCents[currency] = sum;
      } else {
        row.wonWithoutValue += 1;
      }
    }
    rows.set(key, row);
  }

  const campaigns = [...rows.values()].toSorted(
    (a, b) => b.wonConversations - a.wonConversations || b.conversations - a.conversations || a.campaign.localeCompare(b.campaign)
  );
  return {
    campaigns,
    unattributed,
    zeroQualifiedCampaigns: campaigns
      .filter((row) => row.conversations > 0 && row.qualifiedConversations === 0)
      .map((row) => row.campaign),
  };
}
