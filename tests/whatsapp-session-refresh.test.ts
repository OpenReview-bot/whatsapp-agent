import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { SSEBroadcaster } from '../src/server/sse';
import { createApiServer } from '../src/server/api';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import { Database } from 'bun:sqlite';
import { AccountRegistry } from '../src/accounts/account-registry';

const fixtures: string[] = [];
const stores: MemoryStore[] = [];

function makeTempSessionDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wa-session-test-'));
  fixtures.push(dir);
  return dir;
}

afterEach(() => {
  for (const memory of stores.splice(0)) memory.close();
  for (const dir of fixtures.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }
});

describe('WhatsAppSocketClient session refresh and recovery', () => {
  it('clearSession() removes credentials while preserving the stable ownership guard', () => {
    const sessionDir = makeTempSessionDir();
    writeFileSync(join(sessionDir, 'creds.json'), JSON.stringify({ me: { id: 'test' } }));
    writeFileSync(join(sessionDir, 'app-state-sync-key-1.json'), '{}');

    const client = new WhatsAppSocketClient({ sessionDir });
    expect(readdirSync(sessionDir).length).toBe(2);

    client.clearSession();

    expect(existsSync(sessionDir)).toBe(true);
    expect(readdirSync(sessionDir)).toEqual(['.wa-session-owner']);
  });

  it('self-heals when credentials have me populated but registered is false', async () => {
    const sessionDir = makeTempSessionDir();
    // Simulate dead session from previous device logout
    writeFileSync(
      join(sessionDir, 'creds.json'),
      JSON.stringify({
        registered: false,
        me: { id: '201501903990:5@s.whatsapp.net', name: 'Stale' },
        noiseKey: { private: { type: 'Buffer', data: [] }, public: { type: 'Buffer', data: [] } }
      })
    );
    writeFileSync(join(sessionDir, 'stale-sync-key.json'), '{"dummy":true}');

    const client = new WhatsAppSocketClient({ sessionDir });
    expect(readdirSync(sessionDir).length).toBe(2);

    // Calling clearSession or starting with refresh purges stale files
    client.clearSession();
    expect(readdirSync(sessionDir)).toEqual(['.wa-session-owner']);
  });

  it('does NOT auto-flush session during start() when me is populated and registered is false (FL-055 post-pairing reconnect)', async () => {
    const sessionDir = makeTempSessionDir();
    writeFileSync(
      join(sessionDir, 'creds.json'),
      JSON.stringify({
        registered: false,
        me: { id: '201501903990:5@s.whatsapp.net', name: 'User' },
      })
    );
    writeFileSync(join(sessionDir, 'pre-key-1.json'), '{"key":"valid"}');

    let socketCreated = false;
    const client = new WhatsAppSocketClient({
      sessionDir,
      versionProvider: async () => ({ version: [2, 3000, 1043857760] }),
      authStateFactory: async () => ({
        state: { creds: { registered: false, me: { id: '201501903990:5@s.whatsapp.net' } }, keys: {} },
        saveCreds: async () => {}
      }),
      socketFactory: () => {
        socketCreated = true;
        return {
          ev: {
            on: () => {},
            removeAllListeners: () => {}
          },
          authState: { creds: { registered: false } },
          requestPairingCode: async () => { throw new Error('Unexpected pairing request'); },
          sendPresenceUpdate: async () => { throw new Error('Unexpected presence update'); },
          sendMessage: async () => { throw new Error('Unexpected message send'); },
          end: async () => { /* No provider connection was opened by this fake. */ }
        };
      }
    });

    await client.start();

    // Verify session files were NOT purged
    expect(socketCreated).toBe(true);
    expect(existsSync(join(sessionDir, 'pre-key-1.json'))).toBe(true);
    expect(readdirSync(sessionDir).toSorted()).toEqual(['.wa-session-owner', 'creds.json', 'pre-key-1.json']);
    await client.disconnect(false);
  });

  it('disconnect(true) explicitly purges session files', async () => {
    const sessionDir = makeTempSessionDir();
    writeFileSync(join(sessionDir, 'creds.json'), '{}');

    const client = new WhatsAppSocketClient({ sessionDir });
    expect(readdirSync(sessionDir).length).toBe(1);

    await client.disconnect(true);
    expect(readdirSync(sessionDir)).toEqual(['.wa-session-owner']);
  });
});

function createSessionApi(whatsappClient: WhatsAppSocketClient, account?: { accountRegistry: AccountRegistry; accountId: string }) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  return createApiServer({
    whatsappClient,
    memoryStore,
    ...account,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient()), memoryStore),
    sse: new SSEBroadcaster()
  });
}

// #218: a registered account pairs under its own lease and keeps its credentials on disconnect.
function boundAccount() {
  const root = makeTempSessionDir();
  const accountRegistry = new AccountRegistry(new Database(':memory:'));
  const created = accountRegistry.create({ label: 'Sales', transport: 'baileys', brandId: 'default', dataDir: join(root, 'sales'), sessionDir: join(root, 'sales', 'session') }, 'owner', 1);
  if (!created.ok) throw new Error(created.refusal);
  // #220: the owner approves the live pairing these tests start.
  accountRegistry.grantPairing(created.value.id, 'owner', Date.now(), 60 * 60_000);
  return { accountRegistry, accountId: created.value.id };
}

describe('API connect & disconnect endpoints session management', () => {
  it('POST /api/connect forwards refresh flag to whatsappClient.start', async () => {
    const calls: Array<Parameters<WhatsAppSocketClient['start']>> = [];
    const client = new WhatsAppSocketClient({ sessionDir: makeTempSessionDir() });
    client.start = async (...args) => { calls.push(args); };
    const app = createSessionApi(client);

    const res = await app.request('/api/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairingPhoneNumber: '+201012345678', refresh: true })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: 'initiated', phone: '+201012345678', refresh: true });
    expect(calls).toEqual([['+201012345678', { refresh: true }]]);
  });

  it('POST /api/disconnect forwards clearSession flag to whatsappClient.disconnect', async () => {
    const calls: Array<Parameters<WhatsAppSocketClient['disconnect']>> = [];
    const client = new WhatsAppSocketClient({ sessionDir: makeTempSessionDir() });
    client.disconnect = async (...args) => { calls.push(args); };
    const app = createSessionApi(client);

    const res = await app.request('/api/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clearSession: true })
    });

    expect(res.status).toBe(200);
    expect(calls).toEqual([[true]]);
  });

  it('a bound account refuses /api/connect while another process holds its pairing lease (#218)', async () => {
    const account = boundAccount();
    const calls: Array<Parameters<WhatsAppSocketClient['start']>> = [];
    const client = new WhatsAppSocketClient({ sessionDir: makeTempSessionDir() });
    client.start = async (...args) => { calls.push(args); };
    const app = createSessionApi(client, account);
    account.accountRegistry.beginPairing(account.accountId, 'another-process', Date.now(), 60_000);
    account.accountRegistry.grantPairing(account.accountId, 'owner', Date.now(), 60 * 60_000);
    const res = await app.request('/api/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'PAIRING_IN_PROGRESS' });
    expect(calls).toEqual([]);
  });

  it('a bound account keeps its credentials on disconnect unless clearSession is true (#218)', async () => {
    const account = boundAccount();
    const calls: Array<Parameters<WhatsAppSocketClient['disconnect']>> = [];
    const client = new WhatsAppSocketClient({ sessionDir: makeTempSessionDir() });
    client.disconnect = async (...args) => { calls.push(args); };
    client.start = async () => {};
    const app = createSessionApi(client, account);
    expect((await app.request('/api/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(200);
    await app.request('/api/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await app.request('/api/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clearSession: true }) });
    expect(calls).toEqual([[false], [true]]);
    // Disconnect released this process's pairing lease, so another process may pair now (with a new grant).
    account.accountRegistry.grantPairing(account.accountId, 'owner', Date.now(), 60 * 60_000);
    expect(account.accountRegistry.beginPairing(account.accountId, 'another-process', Date.now(), 60_000).ok).toBe(true);
  });

  it('a bound account frees its pairing lease when start() fails before pairing (#218)', async () => {
    const account = boundAccount();
    const client = new WhatsAppSocketClient({ sessionDir: makeTempSessionDir() });
    let state: 'failed' | 'connecting' = 'connecting';
    client.start = async () => { state = 'failed'; };
    client.getState = () => ({ ...WhatsAppSocketClient.prototype.getState.call(client), state });
    const app = createSessionApi(client, account);
    expect((await app.request('/api/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 0));
    account.accountRegistry.grantPairing(account.accountId, 'owner', Date.now(), 60 * 60_000);
    expect(account.accountRegistry.beginPairing(account.accountId, 'another-process', Date.now(), 60_000).ok).toBe(true);
  });

  it('a bound account refuses /api/connect without the owner\'s pairing grant (#220)', async () => {
    const account = boundAccount();
    account.accountRegistry.beginPairing(account.accountId, 'consume-grant', Date.now(), 60_000);
    account.accountRegistry.endPairing(account.accountId, 'consume-grant');
    const calls: Array<Parameters<WhatsAppSocketClient['start']>> = [];
    const client = new WhatsAppSocketClient({ sessionDir: makeTempSessionDir() });
    client.start = async (...args) => { calls.push(args); };
    const app = createSessionApi(client, account);
    const res = await app.request('/api/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'PAIRING_NOT_APPROVED' });
    expect(calls).toEqual([]);
  });
});
