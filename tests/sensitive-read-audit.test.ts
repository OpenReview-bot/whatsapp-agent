import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { AuditChain } from '../src/security/audit-chain';
import { registerSensitiveReadAudit } from '../src/server/sensitive-read-audit';

const CHAT = '201000000930@s.whatsapp.net';

function app(chain: Pick<AuditChain, 'recordRead'>) {
  const server = new Hono();
  registerSensitiveReadAudit(server, chain);
  server.get('/api/chats/:chatId/messages', (c) => c.json({ messages: [] }));
  server.get('/api/contacts/:chatId/dossier', (c) => (c.req.param('chatId') === 'missing' ? c.json({ error: 'nope' }, 404) : c.json({})));
  server.get('/api/chats', (c) => c.json({ chats: [] }));
  server.post('/api/chats/:chatId/messages', (c) => c.json({ ok: true }));
  return server;
}

describe('sensitive reads leave audit rows (#930)', () => {
  it('records a successful read of a conversation or a customer file, with the chat id hashed', async () => {
    const chain = new AuditChain({ dbPath: ':memory:' });
    const server = app(chain);
    await server.request(`/api/chats/${encodeURIComponent(CHAT)}/messages`);
    await server.request(`/api/contacts/${encodeURIComponent(CHAT)}/dossier`);
    const rows = chain.list();
    expect(rows.map((row) => [row.kind, row.action, row.entity])).toEqual([
      ['read', 'contact.dossier.read', 'contact'],
      ['read', 'conversation.read', 'chat'],
    ]);
    expect(JSON.stringify(rows)).not.toContain('201000000930');
    expect(chain.verify()).toEqual({ length: 2, ok: true });
    chain.close();
  });

  it('records nothing for a failed read, a list, or a write', async () => {
    const chain = new AuditChain({ dbPath: ':memory:' });
    const server = app(chain);
    await server.request('/api/contacts/missing/dossier');
    await server.request('/api/chats');
    await server.request(`/api/chats/${CHAT}/messages`, { method: 'POST' });
    expect(chain.list()).toEqual([]);
    chain.close();
  });

  it('keeps the page and reports it when the audit row cannot be written', async () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (line: string) => { lines.push(line); };
    let status = 0;
    try {
      const server = app({ recordRead: () => { throw new Error('disk full'); } });
      status = (await server.request(`/api/chats/${CHAT}/messages`)).status;
    } finally {
      console.error = original;
    }
    expect(status).toBe(200);
    expect(lines.join('\n')).toContain('audit_read_not_recorded');
  });
});
