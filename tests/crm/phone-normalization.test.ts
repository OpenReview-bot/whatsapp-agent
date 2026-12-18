import { describe, expect, test } from 'bun:test';
import { configuredCallingCode, normalizeCrmAddress } from '../../src/crm/phone-normalization';
import { normalizePhoneToChatId, parseContactsCsv } from '../../src/crm/csv';

describe('CRM phone identity', () => {
  test('normalizes international prefixes and equivalent phone JIDs to one contact', () => {
    const expected = { chatId: '201001234567@s.whatsapp.net', phone: '+201001234567' };
    for (const input of ['+20 100 123 4567', '00201001234567', '201001234567@c.us', '00201001234567@s.whatsapp.net']) {
      expect(normalizePhoneToChatId(input)).toEqual(expected);
    }
  });

  test('local trunk numbers follow a validated configured calling code', () => {
    expect(configuredCallingCode({})).toBe('20');
    expect(configuredCallingCode({ WHATSAPP_DEFAULT_CALLING_CODE: '0044' })).toBeNull();
    expect(normalizeCrmAddress('07123456789', '0044')).toBeNull();
    expect(normalizeCrmAddress('00447123456789', '0044')).toEqual({ chatId: '447123456789@s.whatsapp.net', phone: '+447123456789' });
    expect(normalizeCrmAddress('07123456789', '44')).toEqual({ chatId: '447123456789@s.whatsapp.net', phone: '+447123456789' });
  });

  test('Arabic and full-width digits are accepted only for user-entered phone numbers', () => {
    const expected = { chatId: '201001234567@s.whatsapp.net', phone: '+201001234567' };
    for (const raw of ['٠١٠٠ ١٢٣ ٤٥٦٧', '۰۰۲۰۱۰۰۱۲۳۴۵۶۷', '+２０ １００ １２３ ４５６７']) {
      expect(normalizeCrmAddress(raw, '20')).toEqual(expected);
    }
    expect(normalizeCrmAddress('٢٠١٠٠١٢٣٤٥٦٧@lid', '20')).toBeNull();
    expect(normalizeCrmAddress('+٢٠١٠٠١٢٣٤٥٦٧ تحويلة ٢', '20')).toBeNull();
  });

  test('rejects international optional-trunk notation instead of adding a digit to a recipient', () => {
    expect(normalizeCrmAddress('+20 (0)100 123 4567', '20')).toBeNull();
    expect(normalizeCrmAddress('0039 (0)6 6982', '20')).toBeNull();
    expect(normalizeCrmAddress('+39 06 6982', '20')).toEqual({ chatId: '39066982@s.whatsapp.net', phone: '+39066982' });
  });

  test('opaque WhatsApp identities keep their exact address without a phone number', () => {
    for (const chatId of ['201001234567@lid', '201001234567-42@g.us']) {
      expect(normalizePhoneToChatId(chatId)).toEqual({ chatId });
    }
  });

  test('invalid text or unsupported addresses are not assigned to a contact', () => {
    for (const input of ['not a number +201001234567', '+0201001234567', '201001234567@other.invalid']) {
      expect(normalizePhoneToChatId(input)).toBeNull();
    }
  });

  test('CSV retains opaque addresses separately from phone contacts', () => {
    const csv = 'chat_id,name\n201001234567@lid,Linked identity\n00201001234567,Phone identity\n';
    expect(parseContactsCsv(csv).rows.map(row => [row.chatId, row.phone])).toEqual([
      ['201001234567@lid', undefined], ['201001234567@s.whatsapp.net', '+201001234567']
    ]);
  });
});
