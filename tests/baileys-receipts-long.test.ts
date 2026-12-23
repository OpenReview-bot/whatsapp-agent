import { describe, expect, it } from 'bun:test';
import { mapStatusReceipt } from '../src/transport/baileys-receipts';

/** Receipt timestamps can arrive as protobuf Longs; the low word is a signed int32. */
const key = { remoteJid: 'status@broadcast', participant: '201000000000@s.whatsapp.net', id: 'S1' };

describe('Status receipt Long timestamps', () => {
  it('reads a timestamp whose low word is negative as an unsigned value', () => {
    const seconds = 2 ** 31 + 5;
    const receipt = mapStatusReceipt(key, { readTimestamp: { low: seconds | 0, high: 0, unsigned: true } });
    expect(receipt).toEqual({ messageId: 'S1', viewerJid: key.participant, kind: 'viewed', at: seconds * 1000 });
  });

  it('keeps an ordinary Long timestamp unchanged', () => {
    const receipt = mapStatusReceipt(key, { receiptTimestamp: { low: 1_700_000_000, high: 0, unsigned: true } });
    expect(receipt).toEqual({ messageId: 'S1', viewerJid: key.participant, kind: 'delivered', at: 1_700_000_000_000 });
  });
});
