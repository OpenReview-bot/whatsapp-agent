import { expect, spyOn, test } from 'bun:test';
import { crmApi } from '../src/api/crm';

const chatId = '201001234567@s.whatsapp.net';
const chatsBody = {
  ok: true,
  contact: { chatId },
  chats: [{
    chatId: '120363000000000001@g.us', name: 'VIP', isGroup: true, unreadCount: 3,
    contactMessageCount: 2, lastContactMessageAt: 5000,
    lastMessage: { messageId: 'g1', text: 'hi', timestamp: 5000, direction: 'inbound', textProvenance: 'customer' },
  }],
  nextCursor: null,
};
const lastBody = {
  ok: true,
  contact: { chatId },
  interaction: {
    messageId: 'g1', chatId: '120363000000000001@g.us', chatName: 'VIP', isGroup: true,
    timestamp: 5000, direction: 'inbound', text: 'hi', textProvenance: 'customer',
  },
};

test('#582 contact activity client reads chats and last interaction with encoded chat ids', async () => {
  const fetcher = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json(chatsBody))
    .mockResolvedValueOnce(Response.json(lastBody));
  try {
    expect((await crmApi.getContactChats(chatId)).chats[0]?.isGroup).toBe(true);
    expect(fetcher.mock.calls[0]?.[0]).toBe(`/api/crm/contacts/${encodeURIComponent(chatId)}/chats`);
    expect((await crmApi.getLastInteraction(chatId)).interaction?.messageId).toBe('g1');
    expect(fetcher.mock.calls[1]?.[0]).toBe(`/api/crm/contacts/${encodeURIComponent(chatId)}/last-interaction`);
  } finally {
    fetcher.mockRestore();
  }
});

test('#582 contact activity client rejects malformed payloads instead of rendering guesses', async () => {
  const fetcher = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ ok: true, chats: 'nope', nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ ok: true, interaction: 'nope' }));
  try {
    await expect(crmApi.getContactChats(chatId)).rejects.toThrow('Invalid CRM JSON response');
    await expect(crmApi.getLastInteraction(chatId)).rejects.toThrow('Invalid CRM JSON response');
  } finally {
    fetcher.mockRestore();
  }
});
