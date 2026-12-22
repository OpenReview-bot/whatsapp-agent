import {
  validateContactCardPayload,
  validateLocationPayload,
  type ContactCardValidationResult,
  type LocationValidationResult,
} from '../../../src/domain/location-contact-message';

/** #498: the composer shows when the owner capability row enables it; the server stays the authority. */
export function canComposeLocationContact(ownerEnabled: boolean | undefined): boolean {
  return ownerEnabled === true;
}

export function draftLocationPayload(
  latitude: string,
  longitude: string,
  name: string,
  address: string,
): LocationValidationResult {
  return validateLocationPayload({
    latitude: latitude.trim() === '' ? undefined : Number(latitude),
    longitude: longitude.trim() === '' ? undefined : Number(longitude),
    ...(name.trim() ? { name } : {}),
    ...(address.trim() ? { address } : {}),
  });
}

export function draftContactPayload(
  displayName: string,
  organization: string,
  phones: readonly string[],
  email: string,
): ContactCardValidationResult {
  return validateContactCardPayload({
    displayName,
    ...(organization.trim() ? { organization } : {}),
    phones: phones.map((phone) => ({ phone: phone.trim() })).filter((entry) => entry.phone),
    ...(email.trim() ? { emails: [email.trim()] } : {}),
  });
}

export function locationContactReceiptStatus(state: string): 'sent' | 'rejected' | 'pending' {
  if (state === 'accepted' || state === 'delivered' || state === 'read') return 'sent';
  return state === 'failed' || state === 'superseded' ? 'rejected' : 'pending';
}
