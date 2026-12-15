import { describe, expect, it } from 'bun:test';
import { isWhatsAppServiceChat } from '../src/transport/service-chats';

describe('isWhatsAppServiceChat', () => {
  it('recognizes the WhatsApp service account', () => {
    expect(isWhatsAppServiceChat('0@s.whatsapp.net')).toBe(true);
    expect(isWhatsAppServiceChat('0@c.us')).toBe(true);
  });

  it('does not match customers, groups or numbers that merely contain 0', () => {
    expect(isWhatsAppServiceChat('201000000000@s.whatsapp.net')).toBe(false);
    expect(isWhatsAppServiceChat('10@s.whatsapp.net')).toBe(false);
    expect(isWhatsAppServiceChat('0-123@g.us')).toBe(false);
    expect(isWhatsAppServiceChat('')).toBe(false);
  });
});
