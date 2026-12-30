/**
 * #1078: the commercial-claim trace, moved out of the catch-all `src/domain/types.ts` so that file
 * stays inside its 600-code-line budget when a record grows. `src/domain/types.ts` re-exports both
 * names, so every existing import keeps working.
 */

/**
 * #320: one claim's verdict, so the dashboard shows not only what held a reply but what backed
 * each claim that passed: the catalog row, the composed bundle, the official BrandBrain fact
 * (source and version), or the owner rule that approved it.
 */
export interface ClaimEvidenceRecord {
  claim: string;
  kind: 'amount' | 'percent' | 'commitment' | 'words';
  /** Amounts in major units; percents as 0 to 100. Absent for promises and prices in words. */
  value?: number;
  currency?: string;
  verdict: 'verified' | 'unverified';
  /** What backed the claim: `catalog:<SKU>`, `bundle:<SKU>+<SKU>`, `brandbrain:<source>@<version>`, `owner-rule:<id>`. */
  source?: string;
  /** #1078: the line of the backing source around this claim, when the source is a stored document. */
  excerpt?: string;
  /** #1078: where in that source the excerpt sits, as the store recorded it. */
  location?: string;
}

/**
 * #320: what the code check read out of a reply before it was sent. `claims` is every price,
 * percentage and promise found; `unverified` is the subset the turn's evidence does not hold;
 * `evidence` names what was allowed to back a claim, so the owner can see why one passed.
 */
export interface ClaimGateTrace {
  claims: string[];
  unverified: string[];
  evidence: string[];
  /** Per-claim fact/value/verdict records; absent on traces written before they existed. */
  records?: ClaimEvidenceRecord[];
}
