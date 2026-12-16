import { describe, expect, it } from 'bun:test';
import { normalizePhoneToChatId, parseContactsCsv } from '../../src/crm/csv';
import { configuredCallingCode, normalizePhone, phoneVariants } from '../../src/crm/phone-normalization';

// #414: one number, one contact. The same person written as 010…, +2010…, 002010… and 2010… must
// land on the same reachable JID, and a JID the transport already addressed must not be rewritten.

describe('one number, one JID (#414)', () => {
  it('gives an Egyptian local number its country code instead of messaging 010…', () => {
    const normalized = normalizePhone('01012345678');
    expect(normalized?.digits).toBe('201012345678');
    expect(normalized?.chatId).toBe('201012345678@s.whatsapp.net');
    expect(normalized?.phone).toBe('+201012345678');
  });

  it('treats the international and 00 forms as the same number', () => {
    const forms = ['+201012345678', '00201012345678', '201012345678', '01012345678', '+20 101 234 5678'];
    const chatIds = forms.map((form) => normalizePhone(form)?.chatId);
    expect(new Set(chatIds).size).toBe(1);
    expect(chatIds[0]).toBe('201012345678@s.whatsapp.net');
  });

  it('leaves a Gulf number with its own country code alone', () => {
    expect(normalizePhone('+966501234567')?.chatId).toBe('966501234567@s.whatsapp.net');
    expect(normalizePhone('00966501234567')?.chatId).toBe('966501234567@s.whatsapp.net');
  });

  it('uses the deployment calling code for a trunk number elsewhere', () => {
    expect(normalizePhone('0501234567', { defaultCallingCode: '966' })?.chatId).toBe('966501234567@s.whatsapp.net');
  });

  it('passes a JID through untouched, including a lid', () => {
    expect(normalizePhone('201012345678@s.whatsapp.net')).toMatchObject({
      chatId: '201012345678@s.whatsapp.net',
      phone: '+201012345678'
    });
    expect(normalizePhone('88481234567890@lid')?.chatId).toBe('88481234567890@lid');
  });

  it('rejects numbers outside the E.164 range and empty input', () => {
    expect(normalizePhone('12345')).toBeNull();
    expect(normalizePhone('1234567890123456')).toBeNull();
    expect(normalizePhone('   ')).toBeNull();
    expect(normalizePhone(null)).toBeNull();
  });

  it('lists the other spellings of one number, without repeating it', () => {
    expect(phoneVariants('201012345678')).toEqual(['201012345678', '00201012345678', '01012345678']);
    expect(phoneVariants('966501234567', '966')).toEqual(['966501234567', '00966501234567', '0501234567']);
  });

  it('reads the calling code from the environment, defaulting to Egypt', () => {
    expect(configuredCallingCode({})).toBe('20');
    expect(configuredCallingCode({ WHATSAPP_DEFAULT_CALLING_CODE: '+966' })).toBe('966');
  });
});

describe('CSV import files both spellings under one contact (#414)', () => {
  it('maps a trunk-0 import row to the same JID as the international form', () => {
    const csv = 'phone,name\n01012345678,Sara\n+201012345678,Sara again\n00201012345678,Sara third\n';
    const { rows, skipped } = parseContactsCsv(csv);
    expect(skipped).toBe(0);
    expect(rows.map((row) => row.chatId)).toEqual([
      '201012345678@s.whatsapp.net',
      '201012345678@s.whatsapp.net',
      '201012345678@s.whatsapp.net'
    ]);
    expect(rows.map((row) => row.phone)).toEqual(['+201012345678', '+201012345678', '+201012345678']);
  });

  it('still skips a row that is not a number', () => {
    expect(normalizePhoneToChatId('not a number')).toBeNull();
  });
});
