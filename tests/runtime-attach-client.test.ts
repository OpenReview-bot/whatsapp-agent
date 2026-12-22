import { describe, expect, it } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootWithRuntimeAttach, startRuntimeAttachGateway } from '../src/server/runtime-attach';
import { ProcessLifecycleCoordinator } from '../src/server/lifecycle';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createApiServer } from '../src/server/api';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { SSEBroadcaster } from '../src/server/sse';
import type { PairingState } from '../src/domain/types';
import { createAttachedMcpRuntime, readRuntimeAttachClientConfig, verifyRuntimeAttach } from '../src/mcp/runtime-attach-client';
import { pairThroughOwner } from '../src/mcp/attached-pairing';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

function certificate(dir: string, name: string) {
  const key = join(dir, name + '.key');
  const cert = join(dir, name + '.crt');
  const config = join(dir, name + '.cnf');
  writeFileSync(config, '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=127.0.0.1\n[v3]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\n');
  const result = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', config, '-keyout', key, '-out', cert], { stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error('Could not generate synthetic TLS fixture');
  return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
}

describe('authenticated runtime attachment', () => {
  it('asks for the write grant the owner opted into through RUNTIME_ATTACH_WRITE (#200)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-attach-client-cfg-'));
    try {
      const caFile = join(dir, 'ca.pem');
      writeFileSync(caFile, 'certificate');
      const env = {
        RUNTIME_ATTACH_TOKEN: randomBytes(32).toString('base64url'),
        RUNTIME_ATTACH_ID: randomUUID(),
        RUNTIME_ATTACH_PORT: '9876',
        RUNTIME_ATTACH_CA_FILE: caFile
      };
      expect(readRuntimeAttachClientConfig(env).write).toBe(false);
      // Only the explicit opt-in counts, the same rule the runtime applies to its own configuration.
      expect(readRuntimeAttachClientConfig({ ...env, RUNTIME_ATTACH_WRITE: 'true' }).write).toBe(false);
      expect(readRuntimeAttachClientConfig({ ...env, RUNTIME_ATTACH_WRITE: '1' }).write).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('verifies the pinned runtime certificate before disclosing the bearer credential', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-attach-tls-'));
    const token = randomBytes(32).toString('base64url');
    const runtimeId = randomUUID();
    const trusted = certificate(dir, 'trusted');
    const untrusted = certificate(dir, 'untrusted');
    let requests = 0;
    const hostileOptions = {
      hostname: '127.0.0.1', port: 0, tls: untrusted,
      fetch() { requests++; return Response.json({ runtimeId, protocolVersion: 1, grants: ['runtime:attach'] }); },
    };
    const hostile = Bun.serve(hostileOptions);
    try {
      const error: unknown = await verifyRuntimeAttach({ token, runtimeId, port: hostile.port, certificate: trusted.cert, write: false }).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(requests).toBe(0);
    } finally {
      await hostile.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses the write grant an owner did not opt into, and grants it when they did', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-attach-write-'));
    const tls = certificate(dir, 'owner');
    const token = randomBytes(32).toString('base64url');
    const runtimeId = randomUUID();
    const readOnly = startRuntimeAttachGateway({ token, runtimeId, port: 0, tls });
    try {
      const config = { token, runtimeId, port: readOnly.port, certificate: tls.cert, write: true };
      const refused: unknown = await verifyRuntimeAttach(config).catch((reason: unknown) => reason);
      expect(refused).toMatchObject({ message: expect.stringContaining('FORBIDDEN') });
    } finally {
      await readOnly.stop(true);
    }
    const writable = startRuntimeAttachGateway({ token, runtimeId, port: 0, tls, write: true });
    try {
      expect(await verifyRuntimeAttach({ token, runtimeId, port: writable.port, certificate: tls.cert, write: true })).toBeUndefined();
      // The read scope still works on the same owner.
      expect(await verifyRuntimeAttach({ token, runtimeId, port: writable.port, certificate: tls.cert, write: false })).toBeUndefined();
    } finally {
      await writable.stop(true);
    }
  });

  it('negotiates identity and distinguishes unauthorized and unavailable owners', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-attach-tls-'));
    const tls = certificate(dir, 'owner');
    const token = randomBytes(32).toString('base64url');
    const runtimeId = randomUUID();
    const owner = startRuntimeAttachGateway({ token, runtimeId, port: 0, tls });
    const config = { token, runtimeId, port: owner.port, certificate: tls.cert, write: false };
    try {
      expect(await verifyRuntimeAttach(config)).toBeUndefined();
      const unauthorized: unknown = await verifyRuntimeAttach({ ...config, token: randomBytes(32).toString('base64url') }).catch((reason: unknown) => reason);
      expect(unauthorized).toMatchObject({ message: expect.stringContaining('UNAUTHENTICATED') });
      const wrongIdentity: unknown = await verifyRuntimeAttach({ ...config, runtimeId: randomUUID() }).catch((reason: unknown) => reason);
      expect(wrongIdentity).toMatchObject({ message: expect.stringContaining('FORBIDDEN') });
    } finally {
      await owner.stop(true);
    }
    try {
      const unavailable: unknown = await verifyRuntimeAttach(config).catch((reason: unknown) => reason);
      expect(unavailable).toMatchObject({ message: expect.stringContaining('UNAVAILABLE') });
      const clientData = join(dir, 'unavailable-client');
      const proc = Bun.spawn([process.execPath, '--no-env-file', 'src/mcp/cli.ts'], {
        env: {
          PATH: process.env.PATH ?? '',
          MCP_WHATSAPP_CHANNEL: 'attach', DATA_DIR: clientData,
          RUNTIME_ATTACH_ID: runtimeId, RUNTIME_ATTACH_PORT: String(config.port),
          RUNTIME_ATTACH_TOKEN: token, RUNTIME_ATTACH_CA_FILE: join(dir, 'owner.crt'),
        },
        stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      });
      const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(exitCode).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toContain('UNAVAILABLE');
      expect(stderr).not.toContain(token);
      expect(existsSync(clientData)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('three independent stdio clients observe the owner store and provider without creating a local store or granting sends', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-attach-stdio-'));
  const tls = certificate(dir, 'owner');
  const token = randomBytes(32).toString('base64url');
  const runtimeId = randomUUID();
  const lifecycle = new ProcessLifecycleCoordinator();
  const memoryStore = new MemoryStore({ dataDir: join(dir, 'owner-data') });
  const whatsappClient = new WhatsAppSocketClient();
  let state: PairingState = { state: 'connected', updatedAt: Date.now() };
  let sends = 0;
  whatsappClient.getState = () => state;
  whatsappClient.sendMessage = async () => { sends++; return { messageId: 'unexpected' }; };
  const clients: Client[] = [];
  const transports: StdioClientTransport[] = [];
  const chatId = 'synthetic@s.whatsapp.net';
  try {
    const owner = await bootWithRuntimeAttach({ token, runtimeId, port: 0, tls }, lifecycle, async (port, registerReadMcp) => {
      // Fail RED at owner composition before any external client can start.
      const app = createApiServer({
        memoryStore, whatsappClient, sse: new SSEBroadcaster(),
        moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memoryStore),
        registerRuntimeReadMcp: registerReadMcp,
      });
      if (!port || !registerReadMcp) throw new Error('Missing runtime attach listener');
      return { app, port };
    });
    // Verify the actual private endpoint before spawning child processes.
    const probeOptions = {
      method: 'POST', tls: { ca: tls.cert }, headers: {
        authorization: 'Bearer ' + token, 'x-runtime-id': runtimeId, 'x-runtime-protocol-version': '1',
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } }),
    };
    const probe = await fetch('https://127.0.0.1:' + owner.port + '/internal/runtime/v1/mcp', probeOptions);
    expect(probe.status).toBe(200);
    const endpoint = 'https://127.0.0.1:' + owner.port + '/internal/runtime/v1/mcp';
    const badToken = await fetch(endpoint, { ...probeOptions, headers: { ...probeOptions.headers, authorization: 'Bearer ' + randomBytes(32).toString('base64url') } });
    expect(badToken.status).toBe(401);
    const badVersion = await fetch(endpoint, { ...probeOptions, headers: { ...probeOptions.headers, 'x-runtime-protocol-version': '2' } });
    expect(badVersion.status).toBe(409);
    const badIdentity = await fetch(endpoint, { ...probeOptions, headers: { ...probeOptions.headers, 'x-runtime-id': randomUUID() } });
    expect(badIdentity.status).toBe(403);
    for (let i = 0; i < 3; i++) {
      const transport = new StdioClientTransport({
        command: process.execPath, args: ['--no-env-file', 'src/mcp/cli.ts'],
        env: {
          PATH: process.env.PATH ?? '',
          MCP_WHATSAPP_CHANNEL: 'attach', DATA_DIR: join(dir, 'client-' + i),
          RUNTIME_ATTACH_ID: runtimeId, RUNTIME_ATTACH_PORT: String(owner.port),
          RUNTIME_ATTACH_TOKEN: token, RUNTIME_ATTACH_CA_FILE: join(dir, 'owner.crt'),
        },
        stderr: 'pipe',
      });
      const client = new Client({ name: 'independent-client-' + i, version: '1.0.0' });
      transports.push(transport);
      clients.push(client);
    }
    await Promise.all(clients.map((client, i) => {
      const transport = transports[i];
      if (!transport) throw new Error('Missing stdio transport');
      return client.connect(transport, { timeout: 10_000 });
    }));
    memoryStore.addMessage({ id: 'synthetic-message', chatId, sender: chatId, text: 'synthetic inbound', timestamp: Date.now(), isFromMe: false, type: 'text' });
    const unreadBefore = memoryStore.listChats().find(chat => chat.id === chatId)?.unreadCount;
    if (unreadBefore === undefined) throw new Error('Synthetic chat not found');
    expect(unreadBefore).toBeGreaterThan(0);
    const dashboard = await owner.app.request('/api/chats');
    expect(await dashboard.text()).toContain(chatId);
    await Promise.all(clients.map(async (client) => {
      const tools = await client.listTools();
      expect(tools.tools.map(tool => tool.name)).toContain('whatsapp_get_status');
      for (const forbidden of ['whatsapp_send_message', 'whatsapp_query_sql_readonly', 'whatsapp_design_voice_ai', 'whatsapp_simulate_reply', 'whatsapp_audit_key_transparency']) {
        expect(tools.tools.map(tool => tool.name)).not.toContain(forbidden);
      }
      const deniedSql = CallToolResultSchema.parse(await client.callTool({ name: 'whatsapp_query_sql_readonly', arguments: { sql: 'SELECT 1' } }));
      expect(deniedSql.isError).toBe(true);
      const invalidLimit = CallToolResultSchema.parse(await client.callTool({ name: 'whatsapp_get_messages', arguments: { chatId, limit: -1 } }));
      expect(invalidLimit.isError).toBe(true);
      const result = CallToolResultSchema.parse(await client.callTool({ name: 'whatsapp_get_messages', arguments: { chatId } }));
      expect(JSON.stringify(result)).toContain('synthetic inbound');
      const status = CallToolResultSchema.parse(await client.callTool({ name: 'whatsapp_get_status' }));
      const content = status.content[0];
      if (content?.type !== 'text') throw new Error('Missing status result');
      expect(JSON.parse(content.text)).toMatchObject({ connectionState: 'connected' });
      const denied = CallToolResultSchema.parse(await client.callTool({ name: 'whatsapp_send_message', arguments: { chatId, text: 'must not send' } }));
      expect(denied.isError).toBe(true);
    }));
    state = { state: 'disconnected', updatedAt: Date.now() };
    const [first, second] = clients;
    if (!first || !second) throw new Error('Missing clients');
    await first.close();
    const status = CallToolResultSchema.parse(await second.callTool({ name: 'whatsapp_get_status' }));
    const content = status.content[0];
    if (content?.type !== 'text') throw new Error('Missing status result');
    expect(JSON.parse(content.text)).toMatchObject({ connectionState: 'disconnected' });
    expect(memoryStore.listChats().find(chat => chat.id === chatId)?.unreadCount).toBe(unreadBefore);
    expect(sends).toBe(0);
    for (let i = 0; i < 3; i++) expect(existsSync(join(dir, 'client-' + i))).toBe(false);
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    await Promise.allSettled(transports.map(transport => transport.close()));
    await lifecycle.shutdown('MANUAL');
    memoryStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);


it('binds write authority to the negotiated grant and preserves unread state (#200)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-attach-scoped-'));
  const tls = certificate(dir, 'owner');
  const token = randomBytes(32).toString('base64url');
  const runtimeId = randomUUID();
  const lifecycle = new ProcessLifecycleCoordinator();
  const memoryStore = new MemoryStore({ dataDir: join(dir, 'owner-data') });
  const whatsappClient = new WhatsAppSocketClient();
  const chatId = '201000000200@s.whatsapp.net';
  const sent: string[] = [];
  whatsappClient.sendMessage = async (_chatId, text) => { sent.push(text); return { messageId: 'native-' + sent.length }; };
  const clients: Client[] = [];
  const shutdowns: Array<() => Promise<void>> = [];
  const previousWrite = process.env.RUNTIME_ATTACH_WRITE;
  process.env.RUNTIME_ATTACH_WRITE = '1';
  try {
    const port = await bootWithRuntimeAttach({ token, runtimeId, port: 0, tls, write: true }, lifecycle, async (boundPort, registerRuntimeReadMcp) => {
      createApiServer({ memoryStore, whatsappClient, sse: new SSEBroadcaster(), moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memoryStore), registerRuntimeReadMcp });
      if (!boundPort) throw new Error('Missing port');
      return boundPort;
    });
    for (const write of [false, true]) {
      const attached = await createAttachedMcpRuntime({ token, runtimeId, port, certificate: tls.cert, write });
      shutdowns.push(attached.shutdown);
      const client = new Client({ name: 'scope-test', version: '1' });
      clients.push(client);
      const [local, remote] = InMemoryTransport.createLinkedPair();
      await attached.server.connect(remote);
      await client.connect(local);
    }
    const [reader, writer] = clients;
    if (!reader || !writer) throw new Error('Missing clients');
    expect((await reader.listTools()).tools.map(t => t.name)).not.toContain('whatsapp_send_message');
    expect((await writer.listTools()).tools.map(t => t.name)).toContain('whatsapp_send_message');
    const forgedOptions = {
      method: 'POST', tls: { ca: tls.cert },
      headers: { authorization: `Bearer ${token}`, 'x-runtime-id': runtimeId, 'x-runtime-protocol-version': '1', 'x-runtime-write-grant': `${randomBytes(32).toString('base64url')}.${randomBytes(32).toString('base64url')}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    };
    const forged = await fetch(`https://127.0.0.1:${port}/internal/runtime/v1/mcp`, forgedOptions);
    expect(forged.status).toBe(403);
    const denied = CallToolResultSchema.parse(await reader.callTool({ name: 'whatsapp_send_message', arguments: { chatId, text: 'blocked', mutationId: 'read-denied' } }));
    expect(denied.isError).toBe(true);
    memoryStore.addMessage({ id: 'inbound', chatId, sender: chatId, text: 'hello', timestamp: Date.now(), isFromMe: false, type: 'text' });
    const unread = memoryStore.getChat(chatId)?.unreadCount;
    if (unread === undefined) throw new Error('Missing test chat');
    expect(unread).toBeGreaterThan(0);
    await writer.callTool({ name: 'whatsapp_get_messages', arguments: { chatId } });
    expect(memoryStore.getChat(chatId)?.unreadCount).toBe(unread);
    const missingId = await writer.callTool({ name: 'whatsapp_send_message', arguments: { chatId, text: 'missing id' } }).then(r => CallToolResultSchema.parse(r).isError === true, () => true);
    expect(missingId).toBe(true);
    expect(sent).toEqual([]);
    const args = { chatId, text: 'allowed', mutationId: 'stable-send' };
    for (let i = 0; i < 2; i++) expect(CallToolResultSchema.parse(await writer.callTool({ name: 'whatsapp_send_message', arguments: args })).isError).not.toBe(true);
    expect(sent).toEqual(['allowed']);
  } finally {
    if (previousWrite === undefined) delete process.env.RUNTIME_ATTACH_WRITE;
    else process.env.RUNTIME_ATTACH_WRITE = previousWrite;
    await Promise.allSettled(clients.map(c => c.close()));
    await Promise.allSettled(shutdowns.map(close => close()));
    await lifecycle.shutdown('MANUAL');
    memoryStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const names = async (client: Client) => (await client.listTools()).tools.map(t => t.name);

it('grants pairing only through its own scope, and pairs through the owner (#201)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-attach-pair-'));
  const tls = certificate(dir, 'owner');
  const token = randomBytes(32).toString('base64url');
  const runtimeId = randomUUID();
  const lifecycle = new ProcessLifecycleCoordinator();
  const memoryStore = new MemoryStore({ dataDir: join(dir, 'owner-data') });
  const whatsappClient = new WhatsAppSocketClient();
  let state: PairingState = { state: 'disconnected', updatedAt: 0 };
  const starts: Array<string | undefined> = [];
  whatsappClient.getState = () => state;
  whatsappClient.start = async (phone?: string) => {
    starts.push(phone);
    state = { state: 'pairing_code_ready', pairingCode: 'ABCD1234', updatedAt: 1 };
  };
  const clients: Client[] = [];
  const shutdowns: Array<() => Promise<void>> = [];
  try {
    // An owner that did not opt into pairing refuses the scope.
    const plain = startRuntimeAttachGateway({ token, runtimeId, port: 0, tls, write: true });
    try {
      const refused: unknown = await verifyRuntimeAttach({ token, runtimeId, port: plain.port, certificate: tls.cert, write: false, pair: true }).catch((reason: unknown) => reason);
      expect(refused).toMatchObject({ message: expect.stringContaining('FORBIDDEN') });
    } finally {
      await plain.stop(true);
    }

    const port = await bootWithRuntimeAttach({ token, runtimeId, port: 0, tls, write: true, pair: true }, lifecycle, async (boundPort, registerRuntimeReadMcp) => {
      createApiServer({ memoryStore, whatsappClient, sse: new SSEBroadcaster(), moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memoryStore), registerRuntimeReadMcp });
      if (!boundPort) throw new Error('Missing port');
      return boundPort;
    });
    for (const grant of [{ write: false }, { write: true }, { write: false, pair: true }]) {
      const attached = await createAttachedMcpRuntime({ token, runtimeId, port, certificate: tls.cert, ...grant });
      shutdowns.push(attached.shutdown);
      const client = new Client({ name: 'pair-scope-test', version: '1' });
      clients.push(client);
      const [local, remote] = InMemoryTransport.createLinkedPair();
      await attached.server.connect(remote);
      await client.connect(local);
    }
    const [reader, writer, pairer] = clients;
    if (!reader || !writer || !pairer) throw new Error('Missing clients');
    for (const client of [reader, writer]) {
      expect(await names(client)).not.toContain('whatsapp_get_pairing');
      expect(await names(client)).not.toContain('whatsapp_connect_whatsapp');
    }
    const pairTools = await names(pairer);
    expect(pairTools).toContain('whatsapp_get_pairing');
    expect(pairTools).toContain('whatsapp_connect_whatsapp');
    expect(pairTools).not.toContain('whatsapp_send_message');
    const deniedForWriter = CallToolResultSchema.parse(await writer.callTool({ name: 'whatsapp_get_pairing', arguments: {} }));
    expect(deniedForWriter.isError).toBe(true);

    // A random proof in the pairing header is refused, like a forged write proof.
    const forgedPairOptions = {
      method: 'POST', tls: { ca: tls.cert },
      headers: { authorization: `Bearer ${token}`, 'x-runtime-id': runtimeId, 'x-runtime-protocol-version': '1', 'x-runtime-pair-grant': `${randomBytes(32).toString('base64url')}.${randomBytes(32).toString('base64url')}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    };
    const forged = await fetch(`https://127.0.0.1:${port}/internal/runtime/v1/mcp`, forgedPairOptions);
    expect(forged.status).toBe(403);

    const shown: string[] = [];
    let polls = 0;
    const outcome = await pairThroughOwner({
      caller: { callTool: (name, args) => pairer.callTool({ name, arguments: args }) },
      phone: '201000000201',
      show: (kind, value) => { shown.push(`${kind}:${value}`); },
      sleep: async () => {
        polls += 1;
        if (polls === 2) state = { state: 'connected', updatedAt: 2 };
      },
    });
    expect(outcome).toBe('connected');
    expect(starts).toEqual(['201000000201']);
    expect(shown).toEqual(['code:ABCD1234']);
  } finally {
    await Promise.allSettled(clients.map(c => c.close()));
    await Promise.allSettled(shutdowns.map(close => close()));
    await lifecycle.shutdown('MANUAL');
    memoryStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const okHandler = async () => new Response('{}', { headers: { 'content-type': 'application/json' } });

it('a restart revokes every negotiated grant proof (#206)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-attach-revoke-'));
  const tls = certificate(dir, 'owner');
  const token = randomBytes(32).toString('base64url');
  const runtimeId = randomUUID();
  const negotiate = async (port: number) => {
    const options = {
      method: 'POST', tls: { ca: tls.cert },
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ runtimeId, protocolVersion: 1, scope: 'runtime:attach:write' }),
    };
    const body: unknown = await (await fetch(`https://127.0.0.1:${port}/internal/runtime/v1/attach`, options)).json();
    const proof = body && typeof body === 'object' ? Reflect.get(body, 'writeGrant') : undefined;
    if (typeof proof !== 'string') throw new Error('no write grant');
    return proof;
  };
  const mcpStatus = async (port: number, proof: string) => {
    const options = {
      method: 'POST', tls: { ca: tls.cert },
      headers: { authorization: `Bearer ${token}`, 'x-runtime-id': runtimeId, 'x-runtime-protocol-version': '1', 'x-runtime-write-grant': proof, 'content-type': 'application/json' },
      body: '{}',
    };
    return (await fetch(`https://127.0.0.1:${port}/internal/runtime/v1/mcp`, options)).status;
  };
  const first = startRuntimeAttachGateway({ token, runtimeId, port: 0, tls, write: true }, () => true, okHandler);
  let proof = '';
  try {
    proof = await negotiate(first.port);
    expect(await mcpStatus(first.port, proof)).toBe(200);
  } finally {
    await first.stop(true);
  }
  const restarted = startRuntimeAttachGateway({ token, runtimeId, port: 0, tls, write: true }, () => true, okHandler);
  try {
    expect(await mcpStatus(restarted.port, proof)).toBe(403);
  } finally {
    await restarted.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
