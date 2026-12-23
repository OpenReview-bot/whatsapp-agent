import { connect as netConnect, isIP, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { lookup } from 'node:dns/promises';
import { createBoundedDnsLookup, isMetadataOrLinkLocalIp, type DnsLookup } from '../security/ssrf-guard';
import type { EgressProxyConfig } from './egress-proxy';

/** Proxy URL helpers, dialing, deadlines, HTTP CONNECT and SOCKS5 handshakes behind the egress proxy agent. Split out of egress-proxy.ts for #270. */

/** Credential-free endpoint description safe for logs, doctor and APIs. */
export function describeEgressProxy(config: EgressProxyConfig): string {
  const host = isIP(config.host) === 6 ? `[${config.host}]` : config.host;
  return `${config.scheme}://${host}:${config.port}`;
}

/** The full proxy URL for runtime fetch options only — never log this. */
export function egressProxyUrl(config: EgressProxyConfig): string {
  const auth = config.username !== undefined
    ? `${encodeURIComponent(config.username)}${config.password !== undefined ? `:${encodeURIComponent(config.password)}` : ''}@`
    : '';
  const host = isIP(config.host) === 6 ? `[${config.host}]` : config.host;
  return `${config.scheme}://${auth}${host}:${config.port}`;
}

export const MAX_CONNECT_RESPONSE_BYTES = 16_384;

export const defaultLookup: DnsLookup = createBoundedDnsLookup(async (hostname) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => r.address);
});

export class EgressProxyError extends Error {
  readonly code = 'EGRESS_PROXY_FAILED';
  constructor(message: string) {
    super(message);
    this.name = 'EgressProxyError';
  }
}

export function proxyError(config: EgressProxyConfig, detail: string): EgressProxyError {
  return new EgressProxyError(`Egress proxy ${describeEgressProxy(config)}: ${detail}`);
}

/**
 * Resolve + classify the proxy host and return the addresses the socket
 * may connect to. IP literals skip DNS but not classification. Any
 * metadata/link-local answer poisons the whole result (fail closed).
 */
export async function resolveProxyAddresses(config: EgressProxyConfig, lookupImpl: DnsLookup): Promise<string[]> {
  if (isIP(config.host) !== 0) {
    if (isMetadataOrLinkLocalIp(config.host)) {
      throw proxyError(config, 'proxy host is a cloud-metadata or link-local address');
    }
    return [config.host];
  }
  let addresses: string[];
  try {
    addresses = await lookupImpl(config.host);
  } catch {
    throw proxyError(config, 'proxy host could not be resolved');
  }
  if (addresses.length === 0 || !addresses.every((a) => isIP(a) !== 0)) {
    throw proxyError(config, 'proxy host could not be resolved');
  }
  if (addresses.some((a) => isMetadataOrLinkLocalIp(a))) {
    throw proxyError(config, 'proxy host resolves to a cloud-metadata or link-local address');
  }
  return addresses;
}

export interface Deadline {
  remainingMs: () => number;
  expired: () => boolean;
}

export function makeDeadline(timeoutMs: number): Deadline {
  const startedAt = Date.now();
  return {
    remainingMs: () => Math.max(1, timeoutMs - (Date.now() - startedAt)),
    expired: () => Date.now() - startedAt >= timeoutMs,
  };
}

/** Connect a TCP socket to the first reachable validated proxy address. */
export function connectToProxy(config: EgressProxyConfig, addresses: string[], deadline: Deadline): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let index = 0;
    const attempt = () => {
      if (deadline.expired()) {
        reject(proxyError(config, 'timed out connecting to proxy'));
        return;
      }
      const address = addresses[index];
      if (address === undefined) {
        reject(proxyError(config, 'proxy connect refused'));
        return;
      }
      index += 1;
      const socket = netConnect({ host: address, port: config.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(proxyError(config, 'timed out connecting to proxy'));
      }, deadline.remainingMs());
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once('error', () => {
        clearTimeout(timer);
        socket.destroy();
        attempt();
      });
    };
    attempt();
  });
}

/** Wrap a proxy socket in TLS (https proxy scheme). SNI stays on the configured host. */
export function tlsToProxy(config: EgressProxyConfig, socket: Socket, deadline: Deadline): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const tlsSocket = tlsConnect({
      socket,
      ...(isIP(config.host) === 0 ? { servername: config.host } : {}),
      rejectUnauthorized: true,
    });
    const timer = setTimeout(() => {
      tlsSocket.destroy();
      reject(proxyError(config, 'timed out during TLS handshake with proxy'));
    }, deadline.remainingMs());
    tlsSocket.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(tlsSocket);
    });
    tlsSocket.once('error', (err: Error) => {
      clearTimeout(timer);
      reject(proxyError(config, `TLS handshake with proxy failed (${err.message.slice(0, 80)})`));
    });
  });
}

export function authorityFor(host: string, port: number): string {
  return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * Handshake reads run in paused mode via read(): bytes past the
 * handshake stay in the stream buffer for the eventual consumer (HTTP
 * parser, ws, TLS) instead of being consumed and pushed back. Pushback
 * via unshift() does not reliably re-emit under Bun, so it is never
 * used here.
 */
export function readExact(socket: Socket, count: number, deadline: Deadline, config: EgressProxyConfig, stage: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;
    const timer = setTimeout(() => {
      finish(proxyError(config, `timed out during ${stage}`));
    }, deadline.remainingMs());
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('readable', onReadable);
      socket.off('error', onError);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
    };
    const finish = (err?: EgressProxyError) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        resolve(Buffer.concat(chunks, count));
      }
    };
    const onError = () => finish(proxyError(config, `proxy connection failed during ${stage}`));
    const onEnd = () => finish(proxyError(config, `proxy closed the connection during ${stage}`));
    const onReadable = () => {
      while (received < count) {
        const chunk: unknown = socket.read(count - received);
        if (!Buffer.isBuffer(chunk) || chunk.length === 0) break;
        chunks.push(chunk);
        received += chunk.length;
      }
      if (received >= count) finish();
    };
    socket.on('readable', onReadable);
    socket.once('error', onError);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
    onReadable();
  });
}

/** HTTP CONNECT handshake. On success the socket is a raw tunnel to the target. */
export function httpConnect(config: EgressProxyConfig, socket: Socket, targetHost: string, targetPort: number, deadline: Deadline): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const authority = authorityFor(targetHost, targetPort);
    const lines = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      'Proxy-Connection: keep-alive',
    ];
    if (config.username !== undefined) {
      const credentials = Buffer.from(`${config.username}:${config.password ?? ''}`).toString('base64');
      lines.push(`Proxy-Authorization: Basic ${credentials}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);

    // Consume the response headers one byte at a time so tunnel bytes
    // that arrive in the same packet stay buffered for the consumer.
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => {
      finish(proxyError(config, 'timed out waiting for proxy CONNECT response'));
    }, deadline.remainingMs());
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('readable', onReadable);
      socket.off('error', onError);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
    };
    const finish = (err?: EgressProxyError) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        resolve(socket);
      }
    };
    const onError = () => finish(proxyError(config, 'proxy connection failed during CONNECT'));
    const onEnd = () => finish(proxyError(config, 'proxy closed the connection during CONNECT'));
    const onReadable = () => {
      for (;;) {
        const chunk: unknown = socket.read(1);
        if (!Buffer.isBuffer(chunk) || chunk.length === 0) return;
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > MAX_CONNECT_RESPONSE_BYTES) {
          finish(proxyError(config, 'proxy CONNECT response too large'));
          return;
        }
        if (buffer.subarray(-4).equals(Buffer.from('\r\n\r\n'))) break;
      }
      const statusLine = buffer.subarray(0, buffer.indexOf('\r\n')).toString('latin1');
      const status = Number(statusLine.split(' ')[1]);
      if (status !== 200) {
        finish(proxyError(config, `proxy refused CONNECT with status ${Number.isInteger(status) ? status : 'unknown'}`));
        return;
      }
      finish();
    };
    socket.on('readable', onReadable);
    socket.once('error', onError);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
    onReadable();
  });
}

/** Expand one side of an IPv6 literal (before/after `::`) to octets. */
export function expandIPv6Side(part: string): number[] {
  if (part === '') return [];
  return part.split(':').flatMap((group) => {
    if (group.includes('.')) return group.split('.').map(Number);
    const n = Number.parseInt(group, 16);
    return [n >> 8, n & 0xff];
  });
}

/** Encode a SOCKS5 target address; returns null for unencodable hosts. */
export function socksAddress(host: string): Buffer | null {
  const family = isIP(host);
  if (family === 4) {
    return Buffer.from([0x01, ...host.split('.').map(Number)]);
  }
  if (family === 6) {
    const halves = host.split('::');
    const head = expandIPv6Side(halves[0] ?? '');
    const tail = halves.length === 2 ? expandIPv6Side(halves[1] ?? '') : [];
    const fill = 16 - head.length - tail.length;
    if (fill < 0 || (halves.length === 1 && head.length !== 16)) return null;
    return Buffer.from([0x04, ...head, ...Array.from({ length: fill }, () => 0), ...tail]);
  }
  const encoded = Buffer.from(host, 'utf8');
  if (encoded.length === 0 || encoded.length > 255) return null;
  return Buffer.concat([Buffer.from([0x03, encoded.length]), encoded]);
}

/** SOCKS5 handshake (RFC 1928 + RFC 1929 auth). On success the socket tunnels to the target. */
export async function socksConnect(
  config: EgressProxyConfig,
  socket: Socket,
  targetHost: string,
  targetPort: number,
  deadline: Deadline,
  lookupImpl: DnsLookup,
): Promise<Socket> {
  const hasCredentials = config.username !== undefined;
  socket.write(Buffer.from(hasCredentials ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));
  const greeting = await readExact(socket, 2, deadline, config, 'greeting');
  if (greeting[0] !== 0x05) throw proxyError(config, 'proxy did not answer as SOCKS5');
  const method = greeting[1];
  if (method === 0x02) {
    if (!hasCredentials) throw proxyError(config, 'proxy requires SOCKS5 credentials but none are configured');
    const user = Buffer.from(config.username ?? '', 'utf8');
    const pass = Buffer.from(config.password ?? '', 'utf8');
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    const auth = await readExact(socket, 2, deadline, config, 'authentication');
    if (auth[1] !== 0x00) throw proxyError(config, 'proxy rejected SOCKS5 credentials');
  } else if (method !== 0x00) {
    throw proxyError(config, 'proxy offered no acceptable SOCKS5 auth method');
  }

  // socks5 resolves the target locally; socks5h delegates resolution to
  // the proxy by sending the hostname (ATYP 0x03).
  let connectHost = targetHost;
  if (config.scheme === 'socks5' && isIP(targetHost) === 0) {
    let addresses: string[];
    try {
      addresses = await lookupImpl(targetHost);
    } catch {
      throw proxyError(config, 'target host could not be resolved for SOCKS5');
    }
    const first = addresses.find((a) => isIP(a) !== 0);
    if (!first) throw proxyError(config, 'target host could not be resolved for SOCKS5');
    connectHost = first;
  }
  const address = socksAddress(connectHost);
  if (!address) throw proxyError(config, 'target host cannot be encoded for SOCKS5');
  const portBytes = Buffer.alloc(2);
  portBytes.writeUInt16BE(targetPort);
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, portBytes]));

  const replyHead = await readExact(socket, 4, deadline, config, 'connect reply');
  if (replyHead[0] !== 0x05) throw proxyError(config, 'proxy did not answer as SOCKS5');
  if (replyHead[1] !== 0x00) throw proxyError(config, `proxy refused SOCKS5 connect (reply ${replyHead[1]})`);
  const atyp = replyHead[3];
  if (atyp === 0x01) {
    await readExact(socket, 6, deadline, config, 'connect reply');
  } else if (atyp === 0x04) {
    await readExact(socket, 18, deadline, config, 'connect reply');
  } else if (atyp === 0x03) {
    const length = await readExact(socket, 1, deadline, config, 'connect reply');
    await readExact(socket, (length[0] ?? 0) + 2, deadline, config, 'connect reply');
  } else {
    throw proxyError(config, 'proxy sent a malformed SOCKS5 reply');
  }
  return socket;
}

/** Open a tunneled socket to (targetHost, targetPort) through the proxy. */
export async function tunnelTo(
  config: EgressProxyConfig,
  targetHost: string,
  targetPort: number,
  lookupImpl: DnsLookup,
): Promise<Socket> {
  const deadline = makeDeadline(config.timeoutMs);
  const addresses = await resolveProxyAddresses(config, lookupImpl);
  let socket = await connectToProxy(config, addresses, deadline);
  try {
    if (config.scheme === 'https') socket = await tlsToProxy(config, socket, deadline);
    if (config.scheme === 'http' || config.scheme === 'https') {
      return await httpConnect(config, socket, targetHost, targetPort, deadline);
    }
    return await socksConnect(config, socket, targetHost, targetPort, deadline, lookupImpl);
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

export interface EgressProxyAgentOptions {
  lookupImpl?: DnsLookup;
  /** Called after every tunnel attempt; error text is credential-free. */
  onOutcome?: (outcome: { ok: true } | { ok: false; error: string }) => void;
  /**
   * Internal: node:http refuses an agent whose protocol differs from the
   * request's, so plain-http dispatch uses a sibling instance carrying
   * 'http:'. Baileys egress is wss/https, which the default serves.
   */
  protocol?: 'http:' | 'https:';
}
