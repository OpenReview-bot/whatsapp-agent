/**
 * WhatsApp's own service account. It posts the "Welcome to WhatsApp Business"
 * message and account/security notices; it is never a customer to answer.
 */
const WHATSAPP_SERVICE_CHATS = new Set(['0@s.whatsapp.net', '0@c.us']);

export function isWhatsAppServiceChat(chatId: string): boolean {
  return WHATSAPP_SERVICE_CHATS.has(chatId);
}
