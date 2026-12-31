import { brandPath, brandRequest, type BrandScope } from './http';
import { array, fields, nullable, number, oneOf, string, type ContractOutput } from './response-contract-primitives';

/** #1131: transfer references customers sent for chat orders, waiting on the owner's check. */
const claim = fields({
  orderId: string,
  reference: string,
  status: oneOf('submitted', 'conflict', 'verified', 'rejected'),
  submittedAt: number,
  order: nullable(fields({ number: string, totalCents: number, currency: string, status: string })),
});
export type TransferClaimDto = ContractOutput<typeof claim>;

const listed = fields({ claims: array(claim) });
const decided = fields({ claim: fields({ orderId: string, status: string }) });
const path = (scope: BrandScope, suffix = '') => brandPath(scope, `/sales/transfer-claims${suffix}`);

export const transferClaimsApi = {
  async list(scope: BrandScope): Promise<TransferClaimDto[]> {
    return (await brandRequest(scope, path(scope), listed)).claims;
  },
  verify(scope: BrandScope, orderId: string, amountCents: number, reference: string) {
    return brandRequest(scope, path(scope, `/${encodeURIComponent(orderId)}/verify`), decided, 'POST', { amountCents, reference });
  },
  reject(scope: BrandScope, orderId: string) {
    return brandRequest(scope, path(scope, `/${encodeURIComponent(orderId)}/reject`), decided, 'POST', {});
  },
};

/** "450.00" or "450" as typed by the owner, in minor units; anything else reads as none. */
export function parseAmount(text: string): number | undefined {
  const match = /^\s*(\d{1,9})(?:[.,](\d{1,2}))?\s*$/.exec(text);
  if (!match) return undefined;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}
