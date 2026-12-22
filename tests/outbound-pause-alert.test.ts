import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import {
  BAILEYS_ACCOUNT_KEY, DEFAULT_OUTBOUND_POLICY, OutboundBudgetStore, OutboundGate,
} from '../src/domain/outbound-budget';
import { createOutboundPauseAlerter, outboundPauseAlertText } from '../src/domain/outbound-pause-alert';

/** #719: an automatic pause reaches the owner on WhatsApp, once, and the owner's chat is never held. */
const OWNER = '201000000719@s.whatsapp.net';
const CUSTOMER = '201000000001@s.whatsapp.net';
const T0 = 1_700_000_000_000;

interface Sent { chatId: string; text: string; logicalId: string }

function harness(options: { owner?: string; language?: string; fail?: boolean } = {}) {
  const sent: Sent[] = [];
  const queued: Array<() => void> = [];
  const alert = createOutboundPauseAlerter({
    ownerChatId: () => options.owner,
    language: () => options.language ?? 'en',
    send: async (chatId, text, logicalId) => {
      if (options.fail) throw new Error('transport down');
      sent.push({ chatId, text, logicalId });
    },
    schedule: (work) => { queued.push(work); },
  });
  const gate = new OutboundGate({
    store: new OutboundBudgetStore(new Database(':memory:')),
    policy: () => ({ ...DEFAULT_OUTBOUND_POLICY, enabled: true, autoPauseEnabled: true, allowColdOutreach: true }),
    emitCatalog: alert,
    exemptChat: (chatId) => chatId === options.owner,
    now: () => T0,
  });
  const flush = async () => {
    for (const work of queued.splice(0)) work();
    await Promise.resolve();
  };
  return { gate, sent, flush };
}

describe('outbound pause alert (#719)', () => {
  it('alerts the owner once per automatic pause, after the gate call returns', async () => {
    const { gate, sent, flush } = harness({ owner: OWNER });
    gate.recordSignal({ accountKey: BAILEYS_ACCOUNT_KEY, kind: 'restriction', now: T0 });
    expect(sent).toHaveLength(0);
    await flush();
    expect(sent).toEqual([{
      chatId: OWNER,
      text: outboundPauseAlertText('restriction', 'en'),
      logicalId: `outbound_pause:${BAILEYS_ACCOUNT_KEY}:${T0}`,
    }]);
    // Further signals while paused change nothing and send nothing.
    gate.recordSignal({ accountKey: BAILEYS_ACCOUNT_KEY, kind: 'restriction', now: T0 + 1 });
    await flush();
    expect(sent).toHaveLength(1);
  });

  it('stays quiet for a manual pause and when no owner number is set', async () => {
    const manual = harness({ owner: OWNER });
    manual.gate.pause(BAILEYS_ACCOUNT_KEY, 'manual', 'owner');
    await manual.flush();
    expect(manual.sent).toHaveLength(0);

    const noOwner = harness();
    noOwner.gate.recordSignal({ accountKey: BAILEYS_ACCOUNT_KEY, kind: 'restriction', now: T0 });
    await noOwner.flush();
    expect(noOwner.sent).toHaveLength(0);
  });

  it('never throws into the gate when the alert cannot be delivered', async () => {
    const { gate, flush } = harness({ owner: OWNER, fail: true });
    expect(() => gate.recordSignal({ accountKey: BAILEYS_ACCOUNT_KEY, kind: 'restriction', now: T0 })).not.toThrow();
    await flush();
  });

  it('holds proactive sends to customers but never the owner chat while paused', () => {
    const { gate } = harness({ owner: OWNER });
    gate.pause(BAILEYS_ACCOUNT_KEY, 'restriction', 'auto', T0);
    const admit = (chatId: string) => gate.admit({ accountKey: BAILEYS_ACCOUNT_KEY, intentKey: chatId, chatId, sendClass: 'initiated', now: T0 });
    expect(admit(CUSTOMER)).toMatchObject({ decision: 'hold', reason: 'outbound_paused' });
    expect(admit(OWNER)).toEqual({ decision: 'allow' });
  });

  it('writes the alert in the persona language and says replies continue', () => {
    expect(outboundPauseAlertText('low_reply_rate', 'en')).toContain('Replies to customers continue');
    const arabic = outboundPauseAlertText('opt_out_spike', 'ar-SA');
    expect(arabic).toContain('الردود على العملاء مستمرة');
    expect(arabic).not.toContain('Replies');
  });
});
