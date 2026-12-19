import { describe, expect, it } from 'bun:test';
import { SecretProposalStore } from '../src/security/secret-proposals';

describe('SecretProposalStore', () => {
  const sampleCiphertext = ['enc', 'v1', 'deadbeef'].join(':');

  it('scrubs ciphertext on approval while preserving SHA-256 fingerprint', () => {
    const store = new SecretProposalStore();
    const proposed = store.propose(
      {
        proposedKey: 'CRM_WEBHOOK_TOKEN',
        targetScope: 'connector',
        justification: 'Enable CRM webhook delivery',
        valueCiphertext: sampleCiphertext,
        proposedByType: 'agent',
        proposedById: 'copilot-1',
      },
      1_000,
    );

    expect(proposed.status).toBe('pending');
    expect(proposed.valueCiphertext).toBe(sampleCiphertext);
    expect(proposed.valueFingerprintSha256).toHaveLength(64);

    const approved = store.resolve(proposed.id, 'approved', 'verified by owner', 2_000);
    expect(approved?.status).toBe('approved');
    expect(approved?.valueCiphertext).toBeNull();
    expect(approved?.ciphertextScrubbedAt).toBe(2_000);
    expect(approved?.valueFingerprintSha256).toBe(proposed.valueFingerprintSha256);
  });

  it('rejects invalid key formats and expires overdue proposals with ciphertext scrub', () => {
    const store = new SecretProposalStore();
    expect(() =>
      store.propose({
        proposedKey: 'bad-lowercase-key',
        targetScope: 'env',
        justification: 'test',
        valueCiphertext: sampleCiphertext,
        proposedByType: 'agent',
        proposedById: 'copilot-1',
      }),
    ).toThrow('Invalid secret key format');

    const p = store.propose(
      {
        proposedKey: 'SHEET_SYNC_KEY',
        targetScope: 'connector',
        justification: 'Sync inventory sheet',
        valueCiphertext: sampleCiphertext,
        proposedByType: 'agent',
        proposedById: 'copilot-1',
        ttlMs: 60_000,
      },
      0,
    );

    expect(store.sweepExpired(59_999)).toBe(0);
    expect(store.sweepExpired(60_000)).toBe(1);
    const expired = store.list({ status: 'expired' })[0];
    expect(expired?.id).toBe(p.id);
    expect(expired?.valueCiphertext).toBeNull();
    expect(expired?.ciphertextScrubbedAt).toBe(60_000);
  });

  it('enforces the per-proposer pending proposal cap', () => {
    const store = new SecretProposalStore();
    for (let i = 0; i < 20; i += 1) {
      store.propose({
        proposedKey: `KEY_${i}`,
        targetScope: 'env',
        justification: 'cap test',
        valueCiphertext: sampleCiphertext,
        proposedByType: 'agent',
        proposedById: 'copilot-1',
      });
    }
    expect(() =>
      store.propose({
        proposedKey: 'KEY_OVER',
        targetScope: 'env',
        justification: 'should fail',
        valueCiphertext: sampleCiphertext,
        proposedByType: 'agent',
        proposedById: 'copilot-1',
      }),
    ).toThrow('cap (20) reached');
  });
});
