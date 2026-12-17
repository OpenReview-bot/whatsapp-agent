/**
 * #462 slice 3: a customer's answer to a proposal. Accepting is a fact about the customer,
 * and moving the deal is bookkeeping that follows it - so a deal that cannot be advanced
 * never undoes the acceptance. Declining keeps the deal and its value exactly as they were:
 * a lost proposal is information for the owner, not a reason to erase the deal.
 */
import type { ProposalStore, SalesProposal } from './proposal-store';
import type { SalesPipelineStore } from './pipeline-store';
import type { SalesDealState } from './types';

export interface ProposalDecisionResult {
  proposal: SalesProposal;
  /** The deal after the decision, when the caller supplied a pipeline and the deal exists. */
  deal?: SalesDealState;
  /** True only when the deal actually reached post_sale. */
  dealWon: boolean;
  /** Set when the deal could not be advanced; the acceptance still stands. */
  dealNote?: string;
}

export function decideProposal(
  deps: { proposals: Pick<ProposalStore, 'getProposal' | 'decide'>; pipeline?: Pick<SalesPipelineStore, 'confirmWon'> },
  input: { brandId: string; proposalId: string; decision: 'accepted' | 'declined'; reason?: string; now?: number }
): ProposalDecisionResult {
  const existing = deps.proposals.getProposal(input.proposalId);
  if (!existing || existing.brandId !== input.brandId) {
    throw new ProposalDecisionError('not_found', 'Proposal not found');
  }
  if (existing.status !== 'sent') {
    // A decision is only possible on what the customer actually received.
    throw new ProposalDecisionError('not_sent', `A proposal can only be decided once it has been sent (it is ${existing.status})`);
  }
  const proposal = deps.proposals.decide(input.proposalId, input.decision, input.reason, input.now);
  if (input.decision === 'declined') return { proposal, dealWon: false };
  if (!deps.pipeline) return { proposal, dealWon: false, dealNote: 'no pipeline configured' };
  try {
    const deal = deps.pipeline.confirmWon(input.brandId, proposal.chatId, 'proposal accepted');
    return { proposal, deal, dealWon: true };
  } catch (error) {
    // The customer's acceptance is recorded; the deal is bookkeeping and can be fixed later.
    return {
      proposal,
      dealWon: false,
      dealNote: error instanceof Error ? error.message.slice(0, 200) : 'deal could not be advanced',
    };
  }
}

export class ProposalDecisionError extends Error {
  constructor(readonly code: 'not_found' | 'not_sent', message: string) { super(message); this.name = 'ProposalDecisionError'; }
}
