import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { MemoryStore } from '../src/domain/memory-store';
import { isRecord } from '../src/domain/sqlite-values';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { AGENDA_SCHEDULE } from './helpers/agenda-fakes';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #461 remainder: the MCP booking-offer surface. Offering slots over MCP
// goes through the same verified agenda paths as the moderator lane, and
// the offer audit lists what was offered and how it settled.

const NOW = Date.parse('2026-12-21T08:00:00Z');
const KNOWN = '201111222333@s.whatsapp.net';

async function connect(agenda: OwnerAgenda) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  const mockModel = { generateContent: async () => ({ text: JSON.stringify({ reply: 'ok', confidence: 0.9, intent: 'greeting' }) }) };
  const server = createWhatsAppMcpServer({
    memoryStore: memory,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(mockModel), memory),
    ownerAgenda: agenda,
  });
  const client = new Client({ name: 'agenda-booking-mcp-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}):
  Promise<{ isError: boolean; text: string; json: Record<string, unknown> | null }> {
  let res;
  try {
    res = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  } catch (err) {
    return { isError: true, text: err instanceof Error ? err.message : String(err), json: null };
  }
  const item = res.content[0];
  const text = item?.type === 'text' ? item.text : '';
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    json = isRecord(parsed) ? parsed : null;
  } catch {
    json = null;
  }
  return { isError: res.isError === true, text, json };
}

test('MCP booking offers round-trip through the verified agenda paths', async () => {
  const db = new Database(':memory:');
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === KNOWN, () => NOW);
  agenda.configure(AGENDA_SCHEDULE);
  const sent: unknown[] = [];
  agenda.setBookingOfferDelivery(async (chatId, payload) => { sent.push({ chatId, payload }); return true; });
  const client = await connect(agenda);

  const offered = await call(client, 'whatsapp_offer_booking_slots', {
    chatId: KNOWN, serviceId: 'consult', providerId: 'p1',
  });
  expect(offered.isError).toBe(false);
  expect(sent.length).toBe(1);
  const offer = offered.json?.offer;
  expect(isRecord(offer) && offer.state).toBe('offered');

  const listed = await call(client, 'whatsapp_list_booking_offers');
  expect(listed.isError).toBe(false);
  const offers = listed.json?.offers;
  expect(Array.isArray(offers) && offers.length).toBe(1);

  const badChat = await call(client, 'whatsapp_offer_booking_slots', {
    chatId: 'not-a-chat', serviceId: 'consult', providerId: 'p1',
  });
  expect(badChat.isError).toBe(true);

  const unknownService = await call(client, 'whatsapp_offer_booking_slots', {
    chatId: KNOWN, serviceId: 'nope', providerId: 'p1',
  });
  expect(unknownService.isError).toBe(true);
  expect(unknownService.text).toContain('no_hours');
});
