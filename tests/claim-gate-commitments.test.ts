import { describe, expect, it } from 'bun:test';
import { commercialClaimGate } from '../src/domain/commercial-claims';
import { evidenceFromToolResults, type TurnToolResult } from '../src/domain/commercial-evidence';

// #320, from Sourcery's "Promises always held": a promise waits for the owner unless an official fact
// from this turn allows it. Before this, every promise was held however well the turn backed it, so a
// reply that only restated the catalog's own free delivery or refund window still never sent.

const official = (content: unknown, name = 'catalog.get_product'): TurnToolResult => ({
  namespacedName: name,
  trust: 'official',
  ok: true,
  content
});

describe('commitment evidence from official facts (#320)', () => {
  it('reads a free-delivery fact from the catalog result', () => {
    const { evidence, labels } = evidenceFromToolResults([official({ free_shipping: true })]);
    expect(evidence.commitments).toEqual(['free']);
    expect(labels.join(' ')).toContain('free');
  });

  it('reads a refund window and a warranty as facts', () => {
    const { evidence } = evidenceFromToolResults([official({ refund_days: 14, warranty_months: 12 })]);
    expect(evidence.commitments).toContain('refund');
    expect(evidence.commitments).toContain('guarantee');
  });

  it('treats a zero delivery fee as free and a real fee as not free', () => {
    expect(evidenceFromToolResults([official({ delivery_fee: 0 })]).evidence.commitments).toEqual(['free']);
    expect(evidenceFromToolResults([official({ delivery_fee: 45 })]).evidence.commitments).toEqual([]);
  });

  it('does not read a fact that denies the promise', () => {
    expect(evidenceFromToolResults([official({ refund_policy: 'no refunds' })]).evidence.commitments).toEqual([]);
    expect(evidenceFromToolResults([official({ free_shipping: false })]).evidence.commitments).toEqual([]);
  });

  it('takes commitments from an untrusted tool, a failed call or a non-JSON body as nothing', () => {
    const untrusted: TurnToolResult = { namespacedName: 'web.scrape', trust: 'untrusted', ok: true, content: { free_shipping: true } };
    const failed: TurnToolResult = { namespacedName: 'catalog.get_product', trust: 'official', ok: false, content: { free_shipping: true } };
    expect(evidenceFromToolResults([untrusted, failed]).evidence.commitments).toEqual([]);
  });
});

describe('a promise backed by an official fact is not held (#320)', () => {
  it('sends a free-delivery promise the catalog backs', () => {
    const { evidence } = evidenceFromToolResults([official({ free_shipping: true })]);
    const gate = commercialClaimGate('الشحن مجاني على الطلب ده', evidence);
    expect(gate.claims.length).toBeGreaterThan(0);
    expect(gate.unverified).toEqual([]);
  });

  it('still holds a promise the turn does not back', () => {
    const { evidence } = evidenceFromToolResults([official({ free_shipping: true })]);
    const gate = commercialClaimGate('الشحن مجاني وضمان سنة كاملة', evidence);
    expect(gate.unverified.length).toBeGreaterThan(0);
    expect(gate.unverified.join(' ')).not.toContain('مجاني');
  });

  it('holds every promise when the turn produced no evidence at all', () => {
    const gate = commercialClaimGate('الشحن مجاني');
    expect(gate.unverified).toEqual(['مجاني']);
  });

  it('names the allowed commitment in the trace the owner reads', () => {
    const { evidence } = evidenceFromToolResults([official({ free_shipping: true })]);
    const gate = commercialClaimGate('الشحن مجاني', evidence);
    expect(gate.evidence.join(' ')).toContain('free');
  });
});
