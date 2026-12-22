import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { BroadcastStore, campaignReplyRatesFor } from '../src/domain/broadcast-store';
import { DEFAULT_OUTBOUND_POLICY, OutboundBudgetStore, OutboundGate } from '../src/domain/outbound-budget';

/** #719: per-campaign reply rates beside the low-reply rule, so a pause names its campaign. */

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

function seed() {
  const db = new Database(':memory:');
  const broadcasts = new BroadcastStore(db);
  const campaign = (id: string, name: string) => db.query(`
    INSERT INTO broadcast_campaigns (id, name, goal, transport, approval_mode, status, audience_filter_json, rich_content_json,
      follow_up_json, pacing_json, created_at, updated_at)
    VALUES (?, ?, 'goal', 'baileys', 'autonomous', 'running', '{}', '{}', '{}', '{}', ?, ?)
  `).run(id, name, T0, T0);
  let n = 0;
  const recipient = (campaignId: string, chat: string, transport: string, sentAt: number | null, repliedAt: number | null) => {
    n += 1;
    db.query(`
      INSERT INTO broadcast_recipients (id, campaign_id, chat_id, contact_name, transport_used, personalized_text, rich_content_json,
        status, sent_at, replied_at, created_at, updated_at)
      VALUES (?, ?, ?, 'Contact', ?, 'Hi', '{}', ?, ?, ?, ?, ?)
    `).run(`r${n}`, campaignId, `${chat}@s.whatsapp.net`, transport, repliedAt ? 'replied' : 'sent', sentAt, repliedAt, T0, T0);
  };
  campaign('c-quiet', 'Winter offer');
  campaign('c-warm', 'Order follow-up');
  for (const chat of ['2010001', '2010002', '2010003', '2010004']) recipient('c-quiet', chat, 'baileys', T0 + HOUR, null);
  recipient('c-quiet', '2010005', 'baileys', T0 + HOUR, T0 + 2 * HOUR);
  recipient('c-warm', '2010006', 'baileys', T0 + HOUR, T0 + 2 * HOUR);
  recipient('c-warm', '2010007', 'baileys', T0 + HOUR, T0 + 3 * HOUR);
  // Outside the window, on another transport, never sent, or a reply from before the send: none count.
  recipient('c-warm', '2010008', 'baileys', T0 - 30 * HOUR, null);
  recipient('c-warm', '2010009', 'meta-cloud', T0 + HOUR, null);
  recipient('c-warm', '2010010', 'baileys', null, null);
  recipient('c-quiet', '2010011', 'baileys', T0 + 4 * HOUR, T0 + HOUR);
  return { db, broadcasts };
}

describe('campaign reply rates', () => {
  it('counts started and replied chats per campaign in the window, lowest rate first', () => {
    const { broadcasts } = seed();
    expect(broadcasts.campaignReplyRates('baileys', T0, T0 + 5 * HOUR)).toEqual([
      { campaignId: 'c-quiet', name: 'Winter offer', initiatedChats: 6, repliedChats: 1 },
      { campaignId: 'c-warm', name: 'Order follow-up', initiatedChats: 2, repliedChats: 2 },
    ]);
    expect(broadcasts.campaignReplyRates('meta-cloud', T0, T0 + 5 * HOUR)).toEqual([
      { campaignId: 'c-warm', name: 'Order follow-up', initiatedChats: 1, repliedChats: 0 },
    ]);
  });

  it('does not count a reply that lands after the window end', () => {
    const { broadcasts } = seed();
    const rates = broadcasts.campaignReplyRates('baileys', T0, T0 + HOUR + 1);
    expect(rates.find((rate) => rate.campaignId === 'c-warm')?.repliedChats).toBe(0);
  });

  it('rides the number health over the low-reply window for the matching transport', () => {
    const { db, broadcasts } = seed();
    const gate = new OutboundGate({
      store: new OutboundBudgetStore(db),
      policy: () => ({ ...DEFAULT_OUTBOUND_POLICY, enabled: true, lowReplyWindowMs: 24 * HOUR }),
      campaignReplyRates: campaignReplyRatesFor(broadcasts),
    });
    const baileys = gate.health('baileys:default', T0 + 5 * HOUR);
    expect(baileys.campaignReplyRates?.map((rate) => rate.campaignId)).toEqual(['c-quiet', 'c-warm']);
    expect(gate.health('meta:1', T0 + 5 * HOUR).campaignReplyRates).toEqual([
      { campaignId: 'c-warm', name: 'Order follow-up', initiatedChats: 1, repliedChats: 0 },
    ]);
  });

  it('adds no campaign view when no broadcast source is wired', () => {
    const gate = new OutboundGate({ store: new OutboundBudgetStore(new Database(':memory:')), policy: () => DEFAULT_OUTBOUND_POLICY });
    expect(gate.health('baileys:default', T0).campaignReplyRates).toBeUndefined();
  });
});
