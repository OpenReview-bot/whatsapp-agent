import { createHash } from 'node:crypto';

export type SecretProposalStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'expired';
export type SecretTargetScope = 'env' | 'connector';
export type SecretProposerType = 'agent' | 'owner' | 'system';

export interface SecretProposal {
  id: string;
  workspaceId: string;
  proposedKey: string;
  targetScope: SecretTargetScope;
  justification: string;
  valueCiphertext: string | null;
  valueFingerprintSha256: string;
  valueByteLength: number;
  status: SecretProposalStatus;
  proposedByType: SecretProposerType;
  proposedById: string;
  resolutionNote?: string;
  ciphertextScrubbedAt: number | null;
  expiresAt: number;
  createdAt: number;
  resolvedAt: number | null;
}

export interface ProposeSecretInput {
  workspaceId?: string;
  proposedKey: string;
  targetScope: SecretTargetScope;
  justification: string;
  /** Pre-encrypted ciphertext payload produced by the caller's vault adapter. */
  valueCiphertext: string;
  proposedByType: SecretProposerType;
  proposedById: string;
  ttlMs?: number;
}

const KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const MAX_PENDING_PER_PROPOSER = 20;
const MAX_VALUE_BYTES = 64 * 1024;
const DEFAULT_TTL_MS = 14 * 24 * 60 * 60 * 1_000;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Approval-gated secret proposal store (FL-003 / FL-077).
 * Agents cannot write live secrets directly; they submit a bounded ciphertext
 * proposal with justification and TTL, and ciphertext is scrubbed immediately
 * upon approval, rejection, withdrawal, or expiry.
 */
export class SecretProposalStore {
  private readonly proposals: SecretProposal[] = [];

  propose(input: ProposeSecretInput, now = Date.now()): SecretProposal {
    const proposedKey = input.proposedKey.trim();
    if (!KEY_RE.test(proposedKey)) {
      throw new Error(`Invalid secret key format: ${proposedKey}`);
    }
    const justification = input.justification.trim();
    if (!justification) {
      throw new Error('Secret proposal justification is required');
    }
    const byteLength = Buffer.byteLength(input.valueCiphertext, 'utf8');
    if (byteLength === 0 || byteLength > MAX_VALUE_BYTES) {
      throw new Error(`Secret proposal payload must be between 1 and ${MAX_VALUE_BYTES} bytes`);
    }

    const workspaceId = input.workspaceId ?? 'default';
    let pendingForProposer = 0;
    for (const p of this.proposals) {
      if (
        p.workspaceId === workspaceId &&
        p.status === 'pending' &&
        p.proposedById === input.proposedById
      ) {
        pendingForProposer += 1;
      }
    }
    if (pendingForProposer >= MAX_PENDING_PER_PROPOSER) {
      throw new Error(`Pending secret proposal cap (${MAX_PENDING_PER_PROPOSER}) reached`);
    }

    const ttlMs = Math.max(60_000, Math.min(DEFAULT_TTL_MS, input.ttlMs ?? DEFAULT_TTL_MS));
    const proposal: SecretProposal = {
      id: `secp_${crypto.randomUUID().slice(0, 8)}`,
      workspaceId,
      proposedKey,
      targetScope: input.targetScope,
      justification: justification.slice(0, 500),
      valueCiphertext: input.valueCiphertext,
      valueFingerprintSha256: sha256Hex(input.valueCiphertext),
      valueByteLength: byteLength,
      status: 'pending',
      proposedByType: input.proposedByType,
      proposedById: input.proposedById,
      ciphertextScrubbedAt: null,
      expiresAt: now + ttlMs,
      createdAt: now,
      resolvedAt: null,
    };
    this.proposals.push(proposal);
    return { ...proposal };
  }

  resolve(
    proposalId: string,
    status: Exclude<SecretProposalStatus, 'pending'>,
    note?: string,
    now = Date.now(),
  ): SecretProposal | undefined {
    const proposal = this.proposals.find((p) => p.id === proposalId);
    if (!proposal) return undefined;
    if (proposal.status !== 'pending') {
      return { ...proposal };
    }
    proposal.status = status;
    proposal.resolutionNote = note;
    proposal.resolvedAt = now;
    // Scrub ciphertext on every terminal transition so resolved rows retain only fingerprint metadata.
    proposal.valueCiphertext = null;
    proposal.ciphertextScrubbedAt = now;
    return { ...proposal };
  }

  sweepExpired(now = Date.now()): number {
    let expiredCount = 0;
    for (const proposal of this.proposals) {
      if (proposal.status === 'pending' && now >= proposal.expiresAt) {
        proposal.status = 'expired';
        proposal.resolvedAt = now;
        proposal.valueCiphertext = null;
        proposal.ciphertextScrubbedAt = now;
        expiredCount += 1;
      }
    }
    return expiredCount;
  }

  list(options?: { workspaceId?: string; status?: SecretProposalStatus }): SecretProposal[] {
    const workspaceId = options?.workspaceId ?? 'default';
    const out: SecretProposal[] = [];
    for (const p of this.proposals) {
      if (p.workspaceId !== workspaceId) continue;
      if (options?.status && p.status !== options.status) continue;
      out.push({ ...p });
    }
    return out;
  }
}
