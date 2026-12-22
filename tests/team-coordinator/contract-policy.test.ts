import { describe, expect, it } from 'bun:test';
import type { DelegationContract } from '../../src/agent/team-coordinator/executive/ceo-settings';
import {
  applyContractPolicy,
  checkInWindowMinutesFor,
  contractSignals,
  criticalityFloor,
  effectiveExecutionMode,
  isContractPastDue,
  maxPrivateCheckInsFor,
  nudgeLimitFor,
  validateDelegationContract,
} from '../../src/agent/team-coordinator/executive/contract-policy';

const contract = (overrides: Partial<DelegationContract> = {}): DelegationContract => ({
  deliverable: 'final deck PDF in the shared folder',
  doneWhen: ['all 12 slides filled'],
  dueAt: 1_900_000,
  authority: 'decide_within_scope',
  scopeNotes: null,
  checkInEveryMinutes: null,
  verifier: 'ceo',
  criticality: 'low',
  revision: 1,
  ...overrides,
});

describe('#304 contract policy: criticality only ever defaults up', () => {
  it('keeps a clean low contract low when it has a deadline and scoped authority', () => {
    expect(criticalityFloor(contract())).toBe('low');
    expect(applyContractPolicy(contract()).criticality).toBe('low');
  });

  it('raises money, client, legal and production signals to high', () => {
    expect(applyContractPolicy(contract({ deliverable: 'send the payment to the vendor' })).criticality).toBe('high');
    expect(applyContractPolicy(contract({ doneWhen: ['client approved the draft'] })).criticality).toBe('high');
    expect(applyContractPolicy(contract({ scopeNotes: 'legal must review before sending' })).criticality).toBe('high');
    expect(applyContractPolicy(contract({ deliverable: 'deploy the production fix' })).criticality).toBe('high');
    expect(contractSignals(contract({ scopeNotes: 'budget up to 5,000 EGP' }))).toContain('money');
  });

  it('reads Arabic signals in the CEO wording', () => {
    expect(applyContractPolicy(contract({ deliverable: 'حوّل الفلوس للعميل' })).criticality).toBe('high');
    expect(contractSignals(contract({ doneWhen: ['المحامي راجع العقد'] }))).toContain('legal');
    expect(contractSignals(contract({ deliverable: 'جهّز الميزانية' }))).toContain('money');
  });

  it('matches whole words, so a payload is not a payment', () => {
    expect(contractSignals(contract({ deliverable: 'ship the payload schema' }))).toEqual([]);
    expect(applyContractPolicy(contract({ deliverable: 'ship the payload schema' })).criticality).toBe('low');
  });

  it('never lets a needs-approval or deadline-less contract sit at low', () => {
    expect(applyContractPolicy(contract({ authority: 'needs_ceo_approval' })).criticality).toBe('normal');
    expect(applyContractPolicy(contract({ dueAt: null })).criticality).toBe('normal');
    expect(applyContractPolicy(contract({ criticality: 'high', dueAt: null })).criticality).toBe('high');
  });

  it('never lowers a criticality the CEO set', () => {
    expect(applyContractPolicy(contract({ criticality: 'high' })).criticality).toBe('high');
    expect(applyContractPolicy(contract({ criticality: 'normal' })).criticality).toBe('normal');
  });

  it('raises the verifier to the CEO on high work, and leaves none alone below high', () => {
    // #305 keeps auto-accept off by default; a high contract must not silently accept itself.
    expect(applyContractPolicy(contract({ criticality: 'high', verifier: 'none' })).verifier).toBe('ceo');
    expect(applyContractPolicy(contract({ deliverable: 'pay the invoice', verifier: 'none' })).verifier).toBe('ceo');
    expect(applyContractPolicy(contract({ verifier: 'none' })).verifier).toBe('none');
    expect(applyContractPolicy(contract({ criticality: 'high', verifier: { rosterMemberId: 'm-1' } })).verifier)
      .toEqual({ rosterMemberId: 'm-1' });
  });

  it('scans long adversarial text in linear time', () => {
    const hostile = 'paymen clien lega produc '.repeat(20_000);
    const started = performance.now();
    expect(contractSignals(contract({ deliverable: hostile.slice(0, 300), scopeNotes: hostile }))).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('#304 contract policy: per-task tightening', () => {
  it('drafts task messages for approval when the contract demands it, whatever the global mode', () => {
    expect(effectiveExecutionMode('direct', contract({ authority: 'needs_ceo_approval' }))).toBe('approval');
    expect(effectiveExecutionMode('direct', contract({ criticality: 'high' }))).toBe('approval');
    expect(effectiveExecutionMode('direct', contract())).toBe('direct');
    expect(effectiveExecutionMode('direct', null)).toBe('direct');
    expect(effectiveExecutionMode('approval', contract())).toBe('approval');
  });

  it('escalates high work at half the nudge limit with a shorter check-in leash', () => {
    expect(nudgeLimitFor(contract({ criticality: 'high' }), 4)).toBe(2);
    expect(nudgeLimitFor(contract({ criticality: 'high' }), 3)).toBe(2);
    expect(nudgeLimitFor(contract({ criticality: 'high' }), 1)).toBe(1);
    expect(nudgeLimitFor(contract(), 4)).toBe(4);
    expect(nudgeLimitFor(null, 4)).toBe(4);
    expect(checkInWindowMinutesFor(contract({ criticality: 'high' }))).toBe(30);
    expect(checkInWindowMinutesFor(contract())).toBe(60);
    expect(maxPrivateCheckInsFor(contract({ criticality: 'high' }))).toBe(1);
    expect(maxPrivateCheckInsFor(contract())).toBe(2);
  });

  it('calls a contract past due only once its own deadline has passed', () => {
    expect(isContractPastDue(contract({ dueAt: 1_000 }), 1_001)).toBe(true);
    expect(isContractPastDue(contract({ dueAt: 1_000 }), 1_000)).toBe(false);
    expect(isContractPastDue(contract({ dueAt: null }), 9_999)).toBe(false);
    expect(isContractPastDue(null, 9_999)).toBe(false);
  });
});

describe('#304 contract validation for edits', () => {
  const valid = {
    deliverable: 'final deck PDF',
    doneWhen: ['12 slides filled'],
    dueAt: 1_900_000,
    authority: 'decide_within_scope',
    scopeNotes: null,
    checkInEveryMinutes: 90,
    verifier: 'ceo',
    criticality: 'normal',
  };

  it('accepts a complete contract and returns it without a revision', () => {
    const result = validateDelegationContract(valid);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.contract.deliverable).toBe('final deck PDF');
      expect(result.contract.checkInEveryMinutes).toBe(90);
    }
  });

  it('rejects each malformed field with its own reason', () => {
    const cases: Array<[unknown, string]> = [
      [{ ...valid, deliverable: '  ' }, 'deliverable'],
      [{ ...valid, deliverable: 'x'.repeat(301) }, 'deliverable'],
      [{ ...valid, doneWhen: [] }, 'doneWhen'],
      [{ ...valid, doneWhen: ['a', 'b', 'c', 'd'] }, 'doneWhen'],
      [{ ...valid, doneWhen: ['x'.repeat(201)] }, 'doneWhen'],
      [{ ...valid, dueAt: -5 }, 'dueAt'],
      [{ ...valid, dueAt: 1.5 }, 'dueAt'],
      [{ ...valid, authority: 'whatever' }, 'authority'],
      [{ ...valid, scopeNotes: 'x'.repeat(2_001) }, 'scopeNotes'],
      [{ ...valid, checkInEveryMinutes: 4 }, 'checkInEveryMinutes'],
      [{ ...valid, checkInEveryMinutes: 10_081 }, 'checkInEveryMinutes'],
      [{ ...valid, verifier: 'nobody' }, 'verifier'],
      [{ ...valid, verifier: { rosterMemberId: '' } }, 'verifier'],
      [{ ...valid, criticality: 'urgent' }, 'criticality'],
      [null, 'contract'],
      ['text', 'contract'],
    ];
    for (const [input, field] of cases) {
      const result = validateDelegationContract(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain(field);
    }
  });

  it('accepts nullable optionals', () => {
    const result = validateDelegationContract({ ...valid, dueAt: null, checkInEveryMinutes: null, verifier: 'none' });
    expect(result.ok).toBe(true);
  });

  it('refuses a roster-member verifier until a member can settle a claim', () => {
    const result = validateDelegationContract({ ...valid, verifier: { rosterMemberId: 'member-1' } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('roster member');
  });

  it('refuses a deadline a Date cannot represent', () => {
    expect(validateDelegationContract({ ...valid, dueAt: 8.64e15 }).ok).toBe(true);
    const result = validateDelegationContract({ ...valid, dueAt: 8.64e15 + 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('dueAt');
  });

  it('refuses a contract whose stored snapshot the reader would reject', () => {
    // Control characters escape to six characters each in JSON, so raw bounds alone are not enough.
    const result = validateDelegationContract({ ...valid, scopeNotes: String.fromCharCode(1).repeat(1_500) });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('too large');
    expect(validateDelegationContract({ ...valid, scopeNotes: 'x'.repeat(2_000) }).ok).toBe(true);
  });
});
