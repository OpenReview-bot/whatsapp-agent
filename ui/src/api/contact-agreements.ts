import { BASE_URL, handleResponse } from './http';
import { type ContractOutput, array, fields, oneOf, optionalNumber, optionalString, number, string } from './response-contract-primitives';

/** #923: a contact's standing agreements, as the owner routes return them. */
export const AGREEMENT_KINDS = ['meeting', 'approval', 'deadline', 'payment', 'contact', 'other'] as const;
export const MAX_AGREEMENT_CHARS = 280;

const agreement = fields({
  id: string, chatId: string, kind: oneOf(...AGREEMENT_KINDS), body: string, authorId: string,
  status: oneOf('open', 'closed'), createdAt: number, closedAt: optionalNumber, closedBy: optionalString,
});
const agreementList = fields({ chatId: string, agreements: array(agreement) });
const oneAgreement = fields({ agreement });

export type ContactAgreementView = ContractOutput<typeof agreement>;
export type AgreementKindView = typeof AGREEMENT_KINDS[number];

const path = (chatId: string, suffix = '') => `${BASE_URL}/chats/${encodeURIComponent(chatId)}/agreements${suffix}`;

export const contactAgreementsApi = {
  async listAgreements(chatId: string, options: { includeClosed?: boolean; signal?: AbortSignal } = {}): Promise<ContactAgreementView[]> {
    const res = await fetch(path(chatId, options.includeClosed ? '?includeClosed=1' : ''), { cache: 'no-store', signal: options.signal });
    return (await handleResponse(res, 'Failed to load agreements', agreementList)).agreements;
  },

  async addAgreement(chatId: string, kind: AgreementKindView, body: string): Promise<ContactAgreementView> {
    const res = await fetch(path(chatId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, body }),
    });
    return (await handleResponse(res, 'Failed to add the agreement', oneAgreement)).agreement;
  },

  async closeAgreement(chatId: string, id: string): Promise<ContactAgreementView> {
    const res = await fetch(path(chatId, `/${encodeURIComponent(id)}/close`), { method: 'POST' });
    return (await handleResponse(res, 'Failed to close the agreement', oneAgreement)).agreement;
  },
};
