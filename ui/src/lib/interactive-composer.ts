import { validateInteractivePayload, type InteractiveValidationResult } from '../../../src/domain/interactive-message';

export function canComposeInteractive(chatId: string | undefined, isGroup: boolean, ownerEnabled: boolean | undefined): boolean {
  return ownerEnabled === true && !isGroup && /^\d{5,20}@s\.whatsapp\.net$/.test(chatId ?? '');
}

export function draftInteractivePayload(
  kind: 'buttons' | 'list',
  body: string,
  titles: readonly string[],
  buttonLabel: string,
): InteractiveValidationResult {
  const choices = titles.map((title, index) => ({ id: `choice_${index + 1}`, title: title.trim() })).filter(choice => choice.title);
  const names = new Set(choices.map(choice => choice.title.normalize('NFKC').toLowerCase()));
  if (names.size !== choices.length) return { ok: false, errors: [{ field: 'choices', message: 'choice titles must be distinct' }] };
  return validateInteractivePayload(kind === 'buttons'
    ? { kind, body, buttons: choices }
    : { kind, body, buttonLabel, sections: [{ rows: choices }] });
}

export function interactiveReceiptStatus(state: string): 'sent' | 'rejected' | 'pending' {
  if (state === 'accepted' || state === 'delivered' || state === 'read') return 'sent';
  return state === 'failed' || state === 'superseded' ? 'rejected' : 'pending';
}
