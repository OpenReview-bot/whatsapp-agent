import { describe, expect, it } from 'bun:test';
import { createServer, connect as netConnect, Socket, type Server } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import type { WAMessage } from '@whiskeysockets/baileys';
import type { Agent as HttpAgent } from 'node:http';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import {
  createEgressProxyAgent,
  describeEgressProxy,
  egressProxyFetchOptions,
  probeEgressProxy,
  resolveEgressProxyConfig,
  type EgressProxyConfig,
} from '../src/transport/egress-proxy';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';
import { runDoctor, type DoctorProbes } from '../src/doctor';
import { mapBaileysPairingState } from '../src/domain/event-catalog';

// #494: owner-configured egress proxy for the Baileys socket. The contract is
// fail-closed: a configured proxy that is invalid or unreachable must refuse
// the connection, never silently fall back to direct egress, and proxy
// credentials must never appear in any operator surface.

const PROXY_USER = 'proxy-user';
const PROXY_PASS = ['proxy', 'secret', '494'].join('-');

const trackedSockets = new Map<Server, Set<Socket>>();

/**
 * Dual-stack '::' when the host has IPv6, so IPv4 and IPv6 (socks5 local resolution may pick ::1
 * for localhost) both reach the target. A host without IPv6 refuses '::' (Bun throws, Node emits
 * EAFNOSUPPORT); there localhost is 127.0.0.1 only, so an IPv4 bind reaches every client.
 */
const listenHost: Promise<string> = new Promise((resolve) => {
  const probe = createServer();
  probe.once('error', () => resolve('127.0.0.1'));
  try {
    probe.listen(0, '::', () => probe.close(() => resolve('::')));
  } catch {
    resolve('127.0.0.1');
  }
});

async function withoutAmbientNoProxy<T>(run: () => Promise<T>): Promise<T> {
  const saved = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function listen(server: Server): Promise<number> {
  const host = await listenHost;
  const sockets = new Set<Socket>();
  trackedSockets.set(server, sockets);
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, host, () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  // Destroy live sockets first: keep-alive connections (fetch pools,
  // proxy pipes) would otherwise hold server.close() open forever.
  for (const socket of trackedSockets.get(server) ?? []) socket.destroy();
  trackedSockets.delete(server);
  return new Promise((resolve) => server.close(() => resolve()));
}

/** TCP echo target that counts connections and echoes bytes back. */
async function echoTarget(): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> {
  let count = 0;
  const server = createServer((socket) => {
    count += 1;
    socket.on('data', (chunk) => socket.write(chunk));
    socket.on('error', () => undefined);
  });
  const port = await listen(server);
  return { port, connections: () => count, close: () => closeServer(server) };
}

interface ConnectProxy {
  port: number;
  connects: string[];
  authorizations: string[];
  close: () => Promise<void>;
}

/** Minimal HTTP CONNECT proxy recording every CONNECT authority + auth header. */
async function connectProxy(options: { refuse?: boolean } = {}): Promise<ConnectProxy> {
  const connects: string[] = [];
  const authorizations: string[] = [];
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      socket.off('data', onData);
      const head = buffer.subarray(0, end).toString('latin1');
      const rest = buffer.subarray(end + 4);
      const [requestLine = '', ...headerLines] = head.split('\r\n');
      const [method = '', authority = '', version = 'HTTP/1.1'] = requestLine.split(' ');
      const auth = headerLines.find((line) => line.toLowerCase().startsWith('proxy-authorization:'));
      if (auth) authorizations.push(auth.slice(auth.indexOf(':') + 1).trim());
      if (options.refuse) {
        connects.push(authority);
        socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      if (method !== 'CONNECT') {
        // Absolute-form forwarding (what fetch uses for plain http URLs).
        let target: URL;
        try {
          target = new URL(authority);
        } catch {
          socket.destroy();
          return;
        }
        connects.push(`${target.hostname}:${target.port}`);
        const forwardedHeaders = headerLines.filter((line) => !line.toLowerCase().startsWith('proxy-'));
        const dialHost = target.hostname === '127.0.0.2' ? '127.0.0.1' : target.hostname;
        const upstream = netConnect(Number(target.port), dialHost, () => {
          upstream.write(`${method} ${target.pathname}${target.search} ${version}\r\n${forwardedHeaders.join('\r\n')}\r\n\r\n`);
          if (rest.length > 0) upstream.write(rest);
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
        upstream.on('error', () => socket.destroy());
        return;
      }
      connects.push(authority);
      const [host = '', portText = ''] = authority.split(':');
      const upstream = netConnect(Number(portText), host, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length > 0) upstream.write(rest);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      upstream.on('error', () => socket.destroy());
    };
    socket.on('data', onData);
    socket.on('error', () => undefined);
  });
  const port = await listen(server);
  return { port, connects, authorizations, close: () => closeServer(server) };
}

interface SocksProxy {
  port: number;
  requests: Array<{ atyp: number; host: string; port: number }>;
  auths: Array<{ user: string; pass: string }>;
  close: () => Promise<void>;
}

/** Minimal SOCKS5 proxy (RFC 1928/1929) recording auth + request address forms. */
async function socksProxy(options: { requireAuth?: boolean; refuse?: boolean } = {}): Promise<SocksProxy> {
  const requests: SocksProxy['requests'] = [];
  const auths: SocksProxy['auths'] = [];
  const server = createServer((socket) => {
    let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting';
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        const nMethods = buffer[1] ?? 0;
        if (buffer.length < 2 + nMethods) return;
        const methods = [...buffer.subarray(2, 2 + nMethods)];
        buffer = buffer.subarray(2 + nMethods);
        if (options.requireAuth) {
          if (!methods.includes(0x02)) { socket.end(Buffer.from([0x05, 0xff])); return; }
          socket.write(Buffer.from([0x05, 0x02]));
          stage = 'auth';
        } else {
          socket.write(Buffer.from([0x05, 0x00]));
          stage = 'request';
        }
      }
      if (stage === 'auth') {
        if (buffer.length < 2) return;
        const ulen = buffer[1] ?? 0;
        if (buffer.length < 2 + ulen + 1) return;
        const plen = buffer[2 + ulen] ?? 0;
        if (buffer.length < 2 + ulen + 1 + plen) return;
        auths.push({
          user: buffer.subarray(2, 2 + ulen).toString('utf8'),
          pass: buffer.subarray(3 + ulen, 3 + ulen + plen).toString('utf8'),
        });
        buffer = buffer.subarray(3 + ulen + plen);
        socket.write(Buffer.from([0x01, 0x00]));
        stage = 'request';
      }
      if (stage === 'request') {
        if (buffer.length < 4) return;
        const atyp = buffer[3] ?? 0;
        let host = '';
        let headerLength = 0;
        if (atyp === 0x01) {
          if (buffer.length < 10) return;
          host = [...buffer.subarray(4, 8)].join('.');
          headerLength = 10;
        } else if (atyp === 0x04) {
          if (buffer.length < 22) return;
          const groups: string[] = [];
          for (let i = 4; i < 20; i += 2) groups.push(buffer.readUInt16BE(i).toString(16));
          host = groups.join(':');
          headerLength = 22;
        } else if (atyp === 0x03) {
          const len = buffer[4] ?? 0;
          if (buffer.length < 5 + len + 2) return;
          host = buffer.subarray(5, 5 + len).toString('utf8');
          headerLength = 5 + len + 2;
        } else {
          socket.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const port = buffer.readUInt16BE(headerLength - 2);
        const rest = buffer.subarray(headerLength);
        requests.push({ atyp, host, port });
        stage = 'tunnel';
        socket.off('data', onData);
        if (options.refuse) {
          socket.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const upstream = netConnect(port, host, () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rest.length > 0) upstream.write(rest);
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
        upstream.on('error', () => socket.destroy());
      }
    };
    socket.on('data', onData);
    socket.on('error', () => undefined);
  });
  const port = await listen(server);
  return { port, requests, auths, close: () => closeServer(server) };
}

function agentConnect(agent: ReturnType<typeof createEgressProxyAgent>, host: string, port: number, secureEndpoint = false): Promise<Socket> {
  return new Promise((resolve, reject) => {
    agent.createConnection({ host, port, secureEndpoint }, (err, socket) => {
      if (err) reject(err);
      else if (socket instanceof Socket) resolve(socket);
      else reject(new Error('no socket'));
    });
  });
}

/** Connect expecting failure; returns the error for message assertions. */
async function connectError(agent: ReturnType<typeof createEgressProxyAgent>, host: string, port: number): Promise<Error> {
  try {
    const socket = await agentConnect(agent, host, port);
    socket.destroy();
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
  throw new Error('expected the proxied connect to fail');
}

function echoRoundTrip(socket: Socket, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('echo timeout')), 5_000);
    socket.once('data', (chunk: Buffer) => {
      clearTimeout(timer);
      resolve(chunk.toString('utf8'));
    });
    socket.once('error', (err) => { clearTimeout(timer); reject(err); });
    socket.write(payload);
  });
}

const baseConfig = (over: Partial<EgressProxyConfig> = {}): EgressProxyConfig => ({
  scheme: 'http', host: '127.0.0.1', port: 8080, timeoutMs: 2_000, ...over,
});

interface WsLike {
  on(event: 'open', listener: () => void): void;
  on(event: 'message', listener: (data: Buffer | ArrayBuffer | Buffer[]) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  send(data: unknown): void;
  close(): void;
}
interface WssLike {
  on(event: 'connection', listener: (ws: WsLike) => void): void;
  close(): void;
}
interface WsModule {
  WebSocketServer: new (opts: { server: ReturnType<typeof createHttpsServer> }) => WssLike;
  WebSocket: new (url: string, opts: { agent: HttpAgent; ca: string | Buffer }) => WsLike;
}
function isWsModule(v: unknown): v is WsModule {
  return (typeof v === 'object' || typeof v === 'function') && v !== null
    && 'WebSocketServer' in v && typeof v.WebSocketServer === 'function'
    && 'WebSocket' in v && typeof v.WebSocket === 'function';
}

/** Self-signed cert for https/wss targets (Baileys egress is always TLS). */
function testTlsMaterial(): { key: Buffer; cert: string; cleanup: () => void } {
  // The certificate reaches clients from openssl's stdout; the key file
  // is read only to configure the test server. No file data ever flows
  // into an outbound request.
  const dir = mkdtempSync(join(tmpdir(), 'wa-proxy-tls-'));
  const keyPath = join(dir, 'key.pem');
  const result = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath,
    '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error('openssl failed to generate test TLS material');
  const cert = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(result.stdout)?.[0];
  if (!cert) throw new Error('openssl did not emit a certificate');
  return {
    key: readFileSync(keyPath),
    cert,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('egress proxy config resolution (#494)', () => {
  it('unset or blank env means no proxy', () => {
    expect(resolveEgressProxyConfig({}).kind).toBe('none');
    expect(resolveEgressProxyConfig({ WA_EGRESS_PROXY_URL: '  ' }).kind).toBe('none');
  });

  it('accepts http, https, socks5 and socks5h with default ports', () => {
    const cases = [
      ['http://proxy.example.com', 'http', 8080],
      ['https://proxy.example.com', 'https', 443],
      ['socks5://proxy.example.com', 'socks5', 1080],
      ['socks5h://proxy.example.com:9050', 'socks5h', 9050],
    ] as const;
    for (const [url, scheme, port] of cases) {
      const resolved = resolveEgressProxyConfig({ WA_EGRESS_PROXY_URL: url });
      expect(resolved.kind).toBe('configured');
      if (resolved.kind === 'configured') {
        expect(resolved.config.scheme).toBe(scheme);
        expect(resolved.config.port).toBe(port);
        expect(resolved.config.host).toBe('proxy.example.com');
      }
    }
  });

  it('fails closed on bad scheme, missing host, bad port, path and control characters', () => {
    const bad = [
      'ftp://proxy.example.com',
      'proxy.example.com:8080',
      'http://',
      'http://proxy.example.com:99999',
      'http://proxy.example.com:0',
      'socks5://proxy.example.com/path',
      'http://proxy.example.com?x=1',
      'http://proxy.example.com#frag',
      'http://proxy .example.com',
      'http://proxy.example.com\n.evil',
      `http://${'a'.repeat(300)}.example.com`,
    ];
    for (const url of bad) {
      const resolved = resolveEgressProxyConfig({ WA_EGRESS_PROXY_URL: url });
      expect(resolved.kind).toBe('invalid');
    }
  });

  it('blocks metadata/link-local proxy hosts at config time', () => {
    for (const url of ['http://169.254.169.254:8080', 'socks5://[fe80::1]:1080', 'http://100.100.100.200']) {
      expect(resolveEgressProxyConfig({ WA_EGRESS_PROXY_URL: url }).kind).toBe('invalid');
    }
  });

  it('never leaks credentials into descriptions or error messages', () => {
    const resolved = resolveEgressProxyConfig({
      WA_EGRESS_PROXY_URL: `socks5h://${PROXY_USER}:${PROXY_PASS}@proxy.example.com:9050`,
    });
    expect(resolved.kind).toBe('configured');
    if (resolved.kind === 'configured') {
      const described = describeEgressProxy(resolved.config);
      expect(described).toBe('socks5h://proxy.example.com:9050');
      expect(described).not.toContain(PROXY_PASS);
      expect(described).not.toContain(PROXY_USER);
    }
    const invalid = resolveEgressProxyConfig({
      WA_EGRESS_PROXY_URL: `gopher://${PROXY_USER}:${PROXY_PASS}@proxy.example.com`,
    });
    expect(invalid.kind).toBe('invalid');
    if (invalid.kind === 'invalid') {
      expect(invalid.error).not.toContain(PROXY_PASS);
      expect(invalid.error).not.toContain(PROXY_USER);
    }
  });

  it('bounds the handshake timeout env', () => {
    const ok = resolveEgressProxyConfig({ WA_EGRESS_PROXY_URL: 'http://127.0.0.1:8080', WA_EGRESS_PROXY_TIMEOUT_MS: '5000' });
    expect(ok.kind).toBe('configured');
    if (ok.kind === 'configured') expect(ok.config.timeoutMs).toBe(5_000);
    expect(resolveEgressProxyConfig({ WA_EGRESS_PROXY_URL: 'http://127.0.0.1:8080', WA_EGRESS_PROXY_TIMEOUT_MS: '5' }).kind).toBe('invalid');
    expect(resolveEgressProxyConfig({ WA_EGRESS_PROXY_URL: 'http://127.0.0.1:8080', WA_EGRESS_PROXY_TIMEOUT_MS: 'abc' }).kind).toBe('invalid');
  });
});

describe('egress proxy agent wiring (#494)', () => {
  it('tunnels TCP through an HTTP CONNECT proxy with credentials', async () => {
    const target = await echoTarget();
    const proxy = await connectProxy();
    try {
      const agent = createEgressProxyAgent(baseConfig({ port: proxy.port, username: PROXY_USER, password: PROXY_PASS }));
      const socket = await agentConnect(agent, '127.0.0.1', target.port);
      expect(await echoRoundTrip(socket, 'via-connect')).toBe('via-connect');
      socket.destroy();
      expect(proxy.connects).toEqual([`127.0.0.1:${target.port}`]);
      expect(proxy.authorizations).toEqual([`Basic ${Buffer.from(`${PROXY_USER}:${PROXY_PASS}`).toString('base64')}`]);
      expect(target.connections()).toBe(1);
    } finally {
      await proxy.close();
      await target.close();
    }
  });

  it('serves https.request through the CONNECT proxy (fetchAgent upload shape)', async () => {
    const tls = testTlsMaterial();
    const target = createHttpsServer({ key: tls.key, cert: tls.cert }, (_req, res) => { res.end('proxied-https'); });
    const targetPort = await listen(target);
    const proxy = await connectProxy();
    try {
      const agent = createEgressProxyAgent(baseConfig({ port: proxy.port }));
      const body = await new Promise<string>((resolve, reject) => {
        const req = httpsRequest({ host: '127.0.0.1', port: targetPort, path: '/', agent, ca: tls.cert }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        });
        req.on('error', reject);
        req.end();
      });
      expect(body).toBe('proxied-https');
      expect(proxy.connects).toEqual([`127.0.0.1:${targetPort}`]);
    } finally {
      await proxy.close();
      await closeServer(target);
      tls.cleanup();
    }
  });

  it('tunnels through SOCKS5 with username/password auth', async () => {
    const target = await echoTarget();
    const proxy = await socksProxy({ requireAuth: true });
    try {
      const agent = createEgressProxyAgent(baseConfig({
        scheme: 'socks5', port: proxy.port, username: PROXY_USER, password: PROXY_PASS,
      }));
      const socket = await agentConnect(agent, '127.0.0.1', target.port);
      expect(await echoRoundTrip(socket, 'via-socks')).toBe('via-socks');
      socket.destroy();
      expect(proxy.auths).toEqual([{ user: PROXY_USER, pass: PROXY_PASS }]);
      expect(proxy.requests).toEqual([{ atyp: 0x01, host: '127.0.0.1', port: target.port }]);
    } finally {
      await proxy.close();
      await target.close();
    }
  });

  it('socks5h sends the hostname to the proxy (remote DNS), socks5 resolves locally', async () => {
    const target = await echoTarget();
    const proxy = await socksProxy();
    try {
      const remote = createEgressProxyAgent(baseConfig({ scheme: 'socks5h', port: proxy.port }));
      const remoteSocket = await agentConnect(remote, 'localhost', target.port);
      expect(await echoRoundTrip(remoteSocket, 'remote-dns')).toBe('remote-dns');
      remoteSocket.destroy();
      expect(proxy.requests[0]).toEqual({ atyp: 0x03, host: 'localhost', port: target.port });

      const local = createEgressProxyAgent(baseConfig({ scheme: 'socks5', port: proxy.port }));
      const localSocket = await agentConnect(local, 'localhost', target.port);
      expect(await echoRoundTrip(localSocket, 'local-dns')).toBe('local-dns');
      localSocket.destroy();
      // Local resolution sends a numeric address (IPv4 or IPv6), never the name.
      expect([0x01, 0x04].includes(proxy.requests[1]?.atyp ?? -1)).toBe(true);
      expect(['127.0.0.1', '0:0:0:0:0:0:0:1'].includes(proxy.requests[1]?.host ?? '')).toBe(true);
    } finally {
      await proxy.close();
      await target.close();
    }
  });

  it('wraps secure endpoints in TLS after the tunnel (wss shape)', async () => {
    // The target records the first bytes: a TLS ClientHello starts 0x16 0x03.
    let firstBytes: Buffer | undefined;
    const target = createServer((socket) => {
      socket.once('data', (chunk: Buffer) => { firstBytes = chunk; socket.destroy(); });
      socket.on('error', () => undefined);
    });
    const targetPort = await listen(target);
    const proxy = await connectProxy();
    try {
      const agent = createEgressProxyAgent(baseConfig({ port: proxy.port, timeoutMs: 1_500 }));
      await agentConnect(agent, '127.0.0.1', targetPort, true).catch(() => undefined);
      expect(firstBytes?.[0]).toBe(0x16);
      expect(firstBytes?.[1]).toBe(0x03);
    } finally {
      await proxy.close();
      await closeServer(target);
    }
  });

  it('fails closed: unreachable proxy errors and the target sees no direct connection', async () => {
    const target = await echoTarget();
    const dead = createServer();
    const deadPort = await listen(dead);
    await closeServer(dead);
    try {
      const agent = createEgressProxyAgent(baseConfig({ port: deadPort, timeoutMs: 1_000 }));
      expect((await connectError(agent, '127.0.0.1', target.port)).message).toMatch(/proxy/i);
      expect(target.connections()).toBe(0);
    } finally {
      await target.close();
    }
  });

  it('fails closed: a refusing CONNECT proxy errors and never falls back to direct', async () => {
    const target = await echoTarget();
    const proxy = await connectProxy({ refuse: true });
    try {
      const agent = createEgressProxyAgent(baseConfig({ port: proxy.port }));
      expect((await connectError(agent, '127.0.0.1', target.port)).message).toMatch(/403/);
      expect(target.connections()).toBe(0);
    } finally {
      await proxy.close();
      await target.close();
    }
  });

  it('fails closed: a refusing SOCKS proxy errors with the reply code', async () => {
    const target = await echoTarget();
    const proxy = await socksProxy({ refuse: true });
    try {
      const agent = createEgressProxyAgent(baseConfig({ scheme: 'socks5', port: proxy.port }));
      expect((await connectError(agent, '127.0.0.1', target.port)).message).toMatch(/socks5/i);
      expect(target.connections()).toBe(0);
    } finally {
      await proxy.close();
      await target.close();
    }
  });

  it('times out a silent proxy instead of hanging or going direct', async () => {
    const target = await echoTarget();
    const silent = createServer((socket) => { socket.on('data', () => undefined); socket.on('error', () => undefined); });
    const silentPort = await listen(silent);
    try {
      const agent = createEgressProxyAgent(baseConfig({ port: silentPort, timeoutMs: 300 }));
      const started = Date.now();
      expect((await connectError(agent, '127.0.0.1', target.port)).message).toMatch(/timed out|timeout/i);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(target.connections()).toBe(0);
    } finally {
      await closeServer(silent);
      await target.close();
    }
  });

  it('blocks a proxy hostname resolving to a metadata address (DNS stage)', async () => {
    const target = await echoTarget();
    try {
      const agent = createEgressProxyAgent(baseConfig({ host: 'proxy.example.com' }), {
        lookupImpl: async () => ['169.254.169.254'],
      });
      expect((await connectError(agent, '127.0.0.1', target.port)).message).toMatch(/metadata|link-local/i);
      expect(target.connections()).toBe(0);
    } finally {
      await target.close();
    }
  });

  it('connects to the validated proxy address, not a re-resolved one (pinning)', async () => {
    const target = await echoTarget();
    const proxy = await connectProxy();
    let lookups = 0;
    try {
      const agent = createEgressProxyAgent(baseConfig({ host: 'proxy.example.com', port: proxy.port }), {
        lookupImpl: async () => { lookups += 1; return ['127.0.0.1']; },
      });
      const socket = await agentConnect(agent, '127.0.0.1', target.port);
      expect(await echoRoundTrip(socket, 'pinned')).toBe('pinned');
      socket.destroy();
      expect(lookups).toBe(1);
    } finally {
      await proxy.close();
      await target.close();
    }
  });

  it('routes fetch through the proxy via the media fetch options (Bun proxy + dispatcher)', async () => {
    const target = createHttpServer((_req, res) => { res.end('fetched-via-proxy'); });
    const targetPort = await listen(target);
    const proxy = await connectProxy();
    try {
      const config = baseConfig({ port: proxy.port, username: PROXY_USER, password: PROXY_PASS });
      const agent = createEgressProxyAgent(config);
      // 127.0.0.2, not 127.0.0.1: Bun fetch bypasses proxies for
      // loopback names (production media hosts are public, so the
      // proxy applies there exactly as it does here). Bun also honors an
      // ambient NO_PROXY even with an explicit proxy, and a runner that
      // lists 127.0.0.0/8 there would send this request direct.
      const res = await withoutAmbientNoProxy(() => fetch(`http://127.0.0.2:${targetPort}/media`, {
        ...egressProxyFetchOptions(agent, config),
        signal: AbortSignal.timeout(10_000),
      }));
      expect(await res.text()).toBe('fetched-via-proxy');
      expect(proxy.connects).toEqual([`127.0.0.2:${targetPort}`]);
    } finally {
      await proxy.close();
      await closeServer(target);
    }
  });

  it('serves the undici dispatcher contract Baileys uploadWithFetch uses', async () => {
    const target = createHttpServer((_req, res) => { res.end('dispatched-via-proxy'); });
    const targetPort = await listen(target);
    const proxy = await connectProxy();
    try {
      const agent = createEgressProxyAgent(baseConfig({ port: proxy.port }));
      const body = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        agent.dispatch(
          { origin: `http://127.0.0.1:${targetPort}`, path: '/upload', method: 'GET', headers: {} },
          {
            onHeaders: (status) => { expect(status).toBe(200); return true; },
            onData: (chunk) => { chunks.push(chunk); return true; },
            onComplete: () => resolve(Buffer.concat(chunks).toString('utf8')),
            onError: reject,
          },
        );
      });
      expect(body).toBe('dispatched-via-proxy');
      expect(proxy.connects).toEqual([`127.0.0.1:${targetPort}`]);
    } finally {
      await proxy.close();
      await closeServer(target);
    }
  });

  it('carries a wss upgrade through the tunnel (the Baileys socket shape)', async () => {
    const wsMod: unknown = createRequire(import.meta.url)('ws');
    if (!isWsModule(wsMod)) throw new Error('ws module unavailable');
    const { WebSocketServer, WebSocket } = wsMod;
    const tls = testTlsMaterial();
    const target = createHttpsServer({ key: tls.key, cert: tls.cert });
    const wss = new WebSocketServer({ server: target });
    wss.on('connection', (ws) => { ws.on('message', (data) => ws.send(data)); });
    const targetPort = await listen(target);
    const proxy = await connectProxy();
    try {
      const agent = createEgressProxyAgent(baseConfig({ port: proxy.port }));
      const wsOptions = { agent, ca: tls.cert };
      const echoed = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`wss://127.0.0.1:${targetPort}`, wsOptions);
        const timer = setTimeout(() => reject(new Error('ws timeout')), 5_000);
        ws.on('open', () => ws.send('ws-via-proxy'));
        ws.on('message', (data) => {
          clearTimeout(timer);
          ws.close();
          resolve(Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data).toString('utf8'));
        });
        ws.on('error', (err) => { clearTimeout(timer); reject(err); });
      });
      expect(echoed).toBe('ws-via-proxy');
      expect(proxy.connects).toEqual([`127.0.0.1:${targetPort}`]);
    } finally {
      wss.close();
      await proxy.close();
      await closeServer(target);
      tls.cleanup();
    }
  });

  it('probe reports reachable through the proxy and unreachable without leaking credentials', async () => {
    const target = await echoTarget();
    const proxy = await connectProxy();
    try {
      const config = baseConfig({ port: proxy.port, username: PROXY_USER, password: PROXY_PASS });
      const ok = await probeEgressProxy(config, { targetHost: '127.0.0.1', targetPort: target.port });
      expect(ok.ok).toBe(true);

      const dead = createServer();
      const deadPort = await listen(dead);
      await closeServer(dead);
      const bad = await probeEgressProxy({ ...config, port: deadPort, timeoutMs: 500 }, { targetHost: '127.0.0.1', targetPort: target.port });
      expect(bad.ok).toBe(false);
      if (!bad.ok) {
        expect(bad.error).not.toContain(PROXY_PASS);
        expect(bad.error).not.toContain(PROXY_USER);
      }
    } finally {
      await proxy.close();
      await target.close();
    }
  });
});

// --- Socket client integration ----------------------------------------------

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'] = { creds: { registered: true } };
  async sendMessage(): Promise<WAMessage> { return { key: { id: 'out-1' } }; }
  async requestPairingCode(): Promise<string> { return 'PAIR-CODE'; }
  async sendPresenceUpdate() {}
  async end() {}
}

function makeProxyClient(egressProxy: NonNullable<ConstructorParameters<typeof WhatsAppSocketClient>[0]>['egressProxy']) {
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-proxy-'));
  const configs: Array<{ agent?: unknown; fetchAgent?: unknown }> = [];
  const sockets: FakeSocket[] = [];
  const states: Array<{ state: string; error?: string | null }> = [];
  const client = new WhatsAppSocketClient({
    sessionDir,
    egressProxy,
    onStateChange: (snapshot) => { states.push({ state: snapshot.state, error: snapshot.error }); },
    socketFactory: (config) => {
      configs.push({ agent: config.agent, fetchAgent: config.fetchAgent });
      const sock = new FakeSocket();
      sockets.push(sock);
      return sock;
    },
    authStateFactory: async () => ({
      state: { creds: { registered: true }, keys: { get: async () => ({}) } },
      saveCreds: async () => {},
    }),
    versionProvider: async () => ({ version: [2, 3000, 0] }),
    reconnectDelays: { baseMs: 5, maxMs: 15 },
  });
  return { client, configs, sockets, states, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

describe('socket client egress proxy integration (#494)', () => {
  it('passes the proxy agent as agent and fetchAgent at socket construction', async () => {
    const resolution = resolveEgressProxyConfig({ WA_EGRESS_PROXY_URL: `http://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:18080` });
    const { client, configs, cleanup } = makeProxyClient(resolution);
    try {
      await client.start();
      expect(configs).toHaveLength(1);
      expect(configs[0]?.agent).toBeDefined();
      expect(configs[0]?.fetchAgent).toBe(configs[0]?.agent);
      const status = client.getEgressProxyStatus();
      expect(status.configured).toBe(true);
      expect(status.scheme).toBe('http');
      expect(JSON.stringify(status)).not.toContain(PROXY_PASS);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('refuses to construct a socket when the proxy config is invalid (fail-closed)', async () => {
    const resolution = resolveEgressProxyConfig({ WA_EGRESS_PROXY_URL: 'gopher://127.0.0.1:70' });
    const { client, configs, states, cleanup } = makeProxyClient(resolution);
    try {
      await client.start();
      expect(configs).toHaveLength(0);
      expect(client.getState().state).toBe('failed');
      expect(states.at(-1)?.error ?? '').toMatch(/proxy/i);
      expect(client.getEgressProxyStatus().state).toBe('invalid');
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('keeps the proxy agent across reconnects', async () => {
    const resolution = resolveEgressProxyConfig({ WA_EGRESS_PROXY_URL: 'socks5h://127.0.0.1:19050' });
    const { client, configs, sockets, cleanup } = makeProxyClient(resolution);
    try {
      await client.start();
      const first = sockets[0];
      if (!first) throw new Error('expected first socket');
      await first.ev.emit('connection.update', { connection: 'open' });
      // Transient close: the bounded reconnect machinery rebuilds the
      // socket — the new generation must carry the same proxy agent.
      const error = Object.assign(new Error('connection closed'), { output: { statusCode: 428 } });
      await first.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error, date: new Date() } });
      const deadline = Date.now() + 2_000;
      while (configs.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(configs.length).toBeGreaterThanOrEqual(2);
      for (const config of configs) expect(config.agent).toBeDefined();
      expect(configs[1]?.agent).toBe(configs[0]?.agent);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('without a proxy the socket config carries no agent (direct, unchanged)', async () => {
    const { client, configs, cleanup } = makeProxyClient(resolveEgressProxyConfig({}));
    try {
      await client.start();
      expect(configs[0]?.agent).toBeUndefined();
      expect(client.getEgressProxyStatus().configured).toBe(false);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

// --- Doctor + event catalog ---------------------------------------------------

const doctorBase = (over: Partial<DoctorProbes> = {}): DoctorProbes => ({
  bunVersion: '1.4.5',
  env: { GEMINI_API_KEY: 'k' },
  openStorage: () => 2,
  uiBuilt: () => true,
  gcloudAuthenticated: async () => false,
  sessionPaired: () => true,
  ...over,
});

describe('doctor egress proxy checks (#494)', () => {
  it('fails preflight on an invalid proxy config without leaking credentials', async () => {
    const report = await runDoctor(doctorBase({
      env: { GEMINI_API_KEY: 'k', WA_EGRESS_PROXY_URL: `gopher://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:70` },
    }));
    const check = report.checks.find((c) => c.id === 'egress-proxy');
    expect(check?.level).toBe('fail');
    expect(check?.section).toBe('preflight');
    expect(JSON.stringify(report)).not.toContain(PROXY_PASS);
  });

  it('passes live when the proxy probe succeeds, fails when it does not', async () => {
    const env = { GEMINI_API_KEY: 'k', WA_EGRESS_PROXY_URL: `socks5h://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:9050` };
    const ok = await runDoctor(doctorBase({ env, egressProxyProbe: async () => ({ ok: true as const, latencyMs: 12 }) }));
    expect(ok.checks.find((c) => c.id === 'egress-proxy')?.level).toBe('pass');
    expect(JSON.stringify(ok)).not.toContain(PROXY_PASS);

    const bad = await runDoctor(doctorBase({
      env,
      egressProxyProbe: async () => ({ ok: false as const, error: 'proxy connect refused' }),
    }));
    const check = bad.checks.find((c) => c.id === 'egress-proxy');
    expect(check?.level).toBe('fail');
    expect(bad.exitCode).toBe(1);
  });

  it('warns that the proxy is unused in meta-cloud mode', async () => {
    const report = await runDoctor(doctorBase({
      env: {
        GEMINI_API_KEY: 'k', WHATSAPP_TRANSPORT: 'meta-cloud',
        META_CLOUD_GRAPH_VERSION: 'v21.0', META_CLOUD_PHONE_NUMBER_ID: 'p', META_CLOUD_BUSINESS_ACCOUNT_ID: 'b',
        META_CLOUD_ACCESS_TOKEN: 't', META_CLOUD_APP_SECRET: 's', META_CLOUD_VERIFY_TOKEN: 'v', AGENT_AUTOPILOT_BRAND_ID: 'brand',
        WA_EGRESS_PROXY_URL: 'http://127.0.0.1:8080',
      },
    }));
    const check = report.checks.find((c) => c.id === 'egress-proxy');
    expect(check?.level).toBe('warn');
    expect(check?.label).toMatch(/meta-cloud|unused/i);
  });

  it('adds no proxy check when no proxy is configured', async () => {
    const report = await runDoctor(doctorBase());
    expect(report.checks.find((c) => c.id === 'egress-proxy')).toBeUndefined();
  });
});

describe('connection event egress note (#494)', () => {
  it('connection.state_changed carries egress=proxy when proxied', () => {
    const emissions = mapBaileysPairingState({ state: 'connected' }, 'proxy');
    expect(emissions[0]?.data).toMatchObject({ state: 'open', egress: 'proxy' });
  });

  it('connection.state_changed carries egress=direct by default', () => {
    const emissions = mapBaileysPairingState({ state: 'connected' });
    expect(emissions[0]?.data).toMatchObject({ state: 'open', egress: 'direct' });
  });
});
