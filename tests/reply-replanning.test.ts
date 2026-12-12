import { describe, expect, it } from 'bun:test';
import { classifyReplyForPendingActions, detectOptOut } from '../src/agent/reply-replanning';
import { isOptOutMessage } from '../src/crm/compliance-guard';

const NOW = Date.UTC(2026, 11, 12, 10, 0);
const DAY = 86_400_000;

describe('reply replanning: opt-out phrases', () => {
  it.each([
    ['stop.'], ['Stop please'], ['STOP!'], ['unsubscribe'], ['please stop messaging me'], ["don't message me again"],
    ['remove my number'], ['بطلوا تبعتولي'], ['متبعتوليش تاني لو سمحت'], ['وقف الرسايل'], ['الغاء الاشتراك'],
    ['لا ترسلون لي شي'], ['ما ابي رسايل'], ['لا أريد رسائل'], ['توقف'], ['امسحوا رقمي من عندكم']
  ])('opts out on %s', (text) => {
    expect(detectOptOut(text)).not.toBeNull();
  });

  it.each([
    ['Please do not stop sending my order updates'], ["don't stop messaging me"], ['متى يوصل الطلب؟'], ['stop by the shop tomorrow?'],
    ['تمام شكرا']
  ])('does not opt out on %s', (text) => {
    expect(detectOptOut(text)).toBeNull();
  });

  it('names the phrase that matched, for the audit trail', () => {
    expect(detectOptOut('بطلوا تبعتولي يا جماعة')?.phrase).toBe('بطلوا تبعتولي');
  });

  it('is the same rule the compliance guard uses', () => {
    expect(isOptOutMessage('Stop please')).toBe(true);
    expect(isOptOutMessage('بطلوا تبعتولي')).toBe(true);
    expect(isOptOutMessage('Please do not stop sending my order updates')).toBe(false);
    expect(isOptOutMessage('berhenti')).toBe(true);
  });
});

describe('reply replanning: dispositions', () => {
  it.each([
    ['كلمني الأسبوع الجاي', 7],
    ['call me next week', 7],
    ['كلمني بكرة', 1],
    ['ابغاكم تكلموني باكر', 1],
    ['remind me in 3 days', 3],
    ['ابعتلي بعد اسبوعين ان شاء الله', 14],
    ['الشهر القادم من فضلك تواصلوا معي', 30],
    ['كلمني بعدين', 3]
  ])('reschedules "%s" about %d days out', (text, days) => {
    const disposition = classifyReplyForPendingActions(text, NOW);
    expect(disposition.kind).toBe('reschedule');
    if (disposition.kind === 'reschedule') {
      expect(disposition.dueAt).toBe(NOW + days * DAY);
      expect(disposition.reason).toBe('customer_requested_later');
    }
  });

  it('caps a requested delay at 30 days', () => {
    const disposition = classifyReplyForPendingActions('remind me in 90 days', NOW);
    expect(disposition.kind === 'reschedule' && disposition.dueAt).toBe(NOW + 30 * DAY);
  });

  it.each([
    ['خلاص اشتريت من مكان تاني', 'purchase_completed'],
    ['I already bought it, thanks', 'purchase_completed'],
    ['شريته من محل ثاني', 'purchase_completed'],
    ['مش مهتم شكرا', 'not_interested'],
    ['not interested anymore', 'not_interested'],
    ['استلمت الطلب الحمد لله', 'resolved']
  ])('withdraws on "%s" (%s)', (text, reason) => {
    expect(classifyReplyForPendingActions(text, NOW)).toEqual(expect.objectContaining({ kind: 'withdraw', reason }));
  });

  it.each([['لسه ما اشتريتش'], ["I haven't bought it yet"]])('does not read "%s" as a purchase', (text) => {
    expect(classifyReplyForPendingActions(text, NOW).kind).toBe('keep_cancelled');
  });

  it.each([['تمام'], ['I replied to the quote'], ['later'], ['بعدين'], ['تمام هبعتلك بكرة'], ["I'll order next week"]])('keeps today\'s cancel on a neutral reply: %s', (text) => {
    expect(classifyReplyForPendingActions(text, NOW)).toEqual({ kind: 'keep_cancelled', reason: 'customer_replied' });
  });

  it('puts an opt-out ahead of everything else', () => {
    expect(classifyReplyForPendingActions('stop messaging me, call me next week', NOW).kind).toBe('opt_out');
  });
});

describe('reply replanning: review findings', () => {
  it.each([['Not interested, stop messaging me'], ['مش مهتم، وقفوا الرسايل'], ['لا، وقفوا الرسايل'], ['STOP STOP'], ['stop. stop!']])(
    'still opts out on %s',
    (text) => {
      expect(classifyReplyForPendingActions(text, NOW).kind).toBe('opt_out');
    }
  );

  it.each([['Cancel please'], ['الغاء لو سمحت'], ['لا ترسل الطلب قبل ما ادفع'], ['remove me from the waitlist']])(
    'does not opt out on an ordinary order reply: %s',
    (text) => {
      expect(detectOptOut(text)).toBeNull();
    }
  );

  it('keeps the standard one-word keywords as a whole message', () => {
    expect(detectOptOut('CANCEL')).not.toBeNull();
    expect(detectOptOut('end')).not.toBeNull();
  });

  it.each([["I'll follow up next week"], ["I'll reach out tomorrow"]])('does not read the customer\'s own promise as an ask: %s', (text) => {
    expect(classifyReplyForPendingActions(text, NOW).kind).toBe('keep_cancelled');
  });
});

describe('reply replanning: second review round', () => {
  it.each([
    ['why did you stop sending me updates?'], ['stop sending me the wrong size'], ['remove my number from the invoice please'],
    ['I never said stop messaging'], ['انتو ليه بطلوا تبعتوا']
  ])('does not opt out on %s', (text) => {
    expect(detectOptOut(text)).toBeNull();
  });

  it.each([['stop sending me messages'], ['please stop messaging me now'], ['remove my number from your list'], ['امسحوا رقمي من عندكم']])(
    'still opts out on %s',
    (text) => {
      expect(detectOptOut(text)).not.toBeNull();
    }
  );

  it('reads a bare "الغاء" in the scheduler as a withdrawal, not a permanent opt-out', () => {
    expect(classifyReplyForPendingActions('الغاء', NOW)).toEqual(expect.objectContaining({ kind: 'withdraw', reason: 'cancel_keyword' }));
    expect(classifyReplyForPendingActions('Cancel', NOW).kind).toBe('withdraw');
    expect(isOptOutMessage('CANCEL')).toBe(true);
  });

  it.each([['no thanks, but call me tomorrow', 1], ['ما احتاجه الحين، كلمني الشهر الجاي', 30], ['call me after tomorrow', 2]])(
    'lets an explicit ask to be contacted win: %s',
    (text, days) => {
      const disposition = classifyReplyForPendingActions(text, NOW);
      expect(disposition.kind === 'reschedule' && disposition.dueAt).toBe(NOW + days * DAY);
    }
  );
});

describe('reply replanning: third review round', () => {
  it.each([['لا تكلمني بكره'], ['no need to call me later'], ['مش لازم تكلمني بكره']])('does not reschedule a refusal to be called: %s', (text) => {
    expect(classifyReplyForPendingActions(text, NOW).kind).not.toBe('reschedule');
  });

  it('takes the time from the clause that asks', () => {
    const disposition = classifyReplyForPendingActions("don't call me tomorrow, call me next week", NOW);
    expect(disposition.kind === 'reschedule' && disposition.dueAt).toBe(NOW + 7 * DAY);
    expect(classifyReplyForPendingActions("I'll call you tomorrow, text me if anything", NOW).kind).toBe('keep_cancelled');
  });

  it.each([['stop sending me ads'], ['stop sending me promotions'], ['وقفوا الرسايل دي'], ['وقفوا الرسايل بقى'], ['ما ابي رسايل منكم'], ["I'm not interested stop messaging me"], ['I dont want anything stop texting me']])(
    'opts out on %s',
    (text) => {
      expect(classifyReplyForPendingActions(text, NOW).kind).toBe('opt_out');
    }
  );

  it('does not read a message about a strange message as a resolved topic', () => {
    expect(classifyReplyForPendingActions('وصلني رسالة غريبة منكم', NOW).kind).toBe('keep_cancelled');
    expect(classifyReplyForPendingActions('الطلب وصلني الحمد لله', NOW)).toEqual(expect.objectContaining({ kind: 'withdraw', reason: 'resolved' }));
  });
});
