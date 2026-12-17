import { describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  checkOutboundUrl,
  checkOutboundUrlDeliverable,
  guardedFetch,
  isMetadataOrLinkLocalIp,
  isPrivateOrReservedIp,
  readBodyCapped,
  reportSsrfBlock,
  type DnsLookup,
  type GuardedSender,
  type GuardedSenderResponse,
} from '../../src/security/ssrf-guard';

const PUBLIC_V4 = '93.184.216.34';
const PUBLIC_V6 = '2606:4700:4700::1111';

const lookupReturning =
  (addresses: string[]): DnsLookup =>
  async () =>
    addresses;

const failingLookup: DnsLookup = async () => {
  throw new Error('ENOTFOUND');
};

const loopSender: GuardedSender = async (req) =>
  senderResponse(307, { location: req.url.endsWith('/a') ? '/b' : '/a' });

const elsewhereSender: GuardedSender = async () => senderResponse(302, { location: '/elsewhere' });

const nonArrayLookup: DnsLookup = async () => {
  const holder: { value: string[] } = { value: [] };
  holder.value = JSON.parse('"93.184.216.34"');
  return holder.value;
};

function senderResponse(
  status: number,
  { location, body = '' }: { location?: string; body?: string } = {},
): GuardedSenderResponse {
  const headers = new Map<string, string>();
  if (location) headers.set('location', location);
  return {
    status,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    body: (async function* () {
      if (body) yield new TextEncoder().encode(body);
    })(),
  };
}

describe('ssrf-guard classifier additions (#412 max pass)', () => {
  test('blocks documentation 3fff::/20, IETF 2001::/23 assignments and AMT 2001:3::/32', () => {
    for (const ip of ['3fff::1', '3fff:0abc::1', '2001::1', '2001:1::1', '2001:1::2', '2001:3::1', '2001:4:112::1']) {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    }
    expect(isPrivateOrReservedIp('2001:4860:4860::8888')).toBe(false);
    expect(isPrivateOrReservedIp('3ffe::1')).toBe(false);
    expect(isPrivateOrReservedIp('3fff:1000::1')).toBe(false);
  });

  test('blocks AS112/AMT IPv4 anycast special ranges', () => {
    for (const ip of ['192.31.196.1', '192.52.193.1', '192.175.48.1', '192.12.109.1']) {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    }
    expect(isPrivateOrReservedIp('192.31.197.1')).toBe(false);
  });

  test('isMetadataOrLinkLocalIp identifies metadata/link-local incl. embeddings, allows private LAN', () => {
    for (const ip of [
      '169.254.169.254',
      '169.254.170.2',
      '100.100.100.200',
      '0.0.0.0',
      '::',
      'fe80::1',
      'febf::1',
      '::ffff:a9fe:a9fe',
      '::ffff:169.254.169.254',
      '2002:a9fe:a9fe::',
      'fd00:ec2::254', // EC2 IMDS IPv6 endpoint (#446)
    ]) {
      expect(isMetadataOrLinkLocalIp(ip)).toBe(true);
    }
    for (const ip of ['10.0.0.5', '192.168.1.1', '127.0.0.1', PUBLIC_V4, PUBLIC_V6, 'fd00::1', 'not-an-ip']) {
      expect(isMetadataOrLinkLocalIp(ip)).toBe(false);
    }
  });
});

describe('checkOutboundUrl literal guard', () => {
  test('rejects URL credentials in every mode', () => {
    for (const url of [
      'https://user:pass@hooks.example.com/wa',
      'https://user@hooks.example.com/wa',
      'https://:pass@hooks.example.com/wa',
    ]) {
      const res = checkOutboundUrl(url, { allowPrivate: false });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('credentials_not_allowed');
      expect(checkOutboundUrl(url, { allowPrivate: true }).ok).toBe(false);
    }
  });

  test('rejects non-HTTPS schemes', () => {
    for (const url of [
      'http://hooks.example.com/wa',
      'ftp://hooks.example.com/wa',
      'file:///etc/passwd',
      'gopher://hooks.example.com/x',
      'data:text/plain,hi',
      'javascript:alert(1)',
      'ws://hooks.example.com/socket',
    ]) {
      const res = checkOutboundUrl(url, { allowPrivate: false });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('scheme_not_allowed');
    }
  });

  test('blocks encoded IPv4 spellings via WHATWG normalization', () => {
    for (const url of [
      'https://2130706433/hook',
      'https://0x7f000001/hook',
      'https://0177.0.0.1/hook',
      'https://0x7f.1/hook',
      'https://2852039166/latest/meta-data',
      'https://[0:0:0:0:0:ffff:127.0.0.1]/hook',
      'https://0.0.0.0/hook',
    ]) {
      expect(checkOutboundUrl(url, { allowPrivate: false }).ok).toBe(false);
    }
  });

  test('blocks internal names incl. home.arpa and broadcasthost; strips fragment', () => {
    for (const url of [
      'https://router.home.arpa/hook',
      'https://broadcasthost/hook',
      'https://svc.internal/hook',
    ]) {
      const res = checkOutboundUrl(url, { allowPrivate: false });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('internal_name');
    }
    const ok = checkOutboundUrl('https://hooks.example.com/wa#section', { allowPrivate: false });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.url).toBe('https://hooks.example.com/wa');
  });

  test('metadata-only mode (funnel) allows private/loopback but never metadata literals', () => {
    const funnel = { allowHttp: true, blockMode: 'metadata-only' as const };
    expect(checkOutboundUrl('http://127.0.0.1:3000/api/brand/stock', funnel).ok).toBe(true);
    expect(checkOutboundUrl('http://wh1.internal/stock', funnel).ok).toBe(true);
    for (const url of [
      'http://169.254.169.254/latest/meta-data',
      'http://[::ffff:a9fe:a9fe]/latest/meta-data',
      'http://[fe80::1]/x',
      'http://100.100.100.200/x',
      'ftp://wh1.internal/stock',
      'http://user:pass@wh1.internal/stock',
    ]) {
      expect(checkOutboundUrl(url, funnel).ok).toBe(false);
    }
  });
});

describe('checkOutboundUrlDeliverable DNS guard', () => {
  test('fails closed on DNS error, empty and non-array answers', async () => {
    const url = 'https://hooks.example.com/wa';
    for (const lookupImpl of [failingLookup, lookupReturning([]), nonArrayLookup]) {
      const res = await checkOutboundUrlDeliverable(url, { allowPrivate: false, lookupImpl });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('dns_resolution_failed');
    }
  });

  test('mixed public+private answers block with dns_private_address', async () => {
    const res = await checkOutboundUrlDeliverable('https://hooks.example.com/wa', {
      allowPrivate: false,
      lookupImpl: lookupReturning([PUBLIC_V4, PUBLIC_V6, 'fd00::1']),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('dns_private_address');
  });

  test('returns validated addresses for pinning', async () => {
    const res = await checkOutboundUrlDeliverable('https://hooks.example.com/wa', {
      allowPrivate: false,
      lookupImpl: lookupReturning([PUBLIC_V4, PUBLIC_V6]),
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.addresses).toEqual([PUBLIC_V4, PUBLIC_V6]);
  });

  test('metadata-only DNS check blocks metadata resolutions and fails closed on DNS failure', async () => {
    const funnel = { allowHttp: true, blockMode: 'metadata-only' as const };
    const blocked = await checkOutboundUrlDeliverable('http://wh1.internal/stock', {
      ...funnel,
      lookupImpl: lookupReturning(['169.254.169.254']),
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toBe('dns_metadata_address');

    const privateOk = await checkOutboundUrlDeliverable('http://wh1.internal/stock', {
      ...funnel,
      lookupImpl: lookupReturning(['10.0.0.5']),
    });
    expect(privateOk.ok).toBe(true);

    const dnsDown = await checkOutboundUrlDeliverable('http://wh1.internal/stock', {
      ...funnel,
      lookupImpl: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    expect(dnsDown.ok).toBe(false);
    if (!dnsDown.ok) expect(dnsDown.reason).toBe('dns_resolution_failed');
    for (const lookupImpl of [lookupReturning([]), nonArrayLookup, lookupReturning(['invalid-address'])]) {
      const result = await checkOutboundUrlDeliverable('http://wh1.internal/stock', { ...funnel, lookupImpl });
      expect(result.ok).toBe(false);
    }
  });
});

describe('guardedFetch redirect + pinning behavior', () => {
  const baseOpts = {
    surface: 'test',
    allowPrivate: false,
    lookupImpl: lookupReturning([PUBLIC_V4]),
    timeoutMs: 5_000,
  };

  test('aborted DNS wait settles before lookup completes and never sends', async () => {
    const controller = new AbortController();
    const lookup = Promise.withResolvers<string[]>();
    let sends = 0;
    const pending = guardedFetch('https://hooks.example.com/wa', {}, {
      ...baseOpts, redirectPolicy: 'none', signal: controller.signal,
      lookupImpl: () => lookup.promise,
      senderImpl: async () => { sends++; return senderResponse(200); },
    });
    controller.abort(new DOMException('Cancelled', 'AbortError'));
    const outcome = await Promise.race([pending.catch((err: unknown) => err), Bun.sleep(100).then(() => 'still pending')]);
    lookup.resolve([PUBLIC_V4]);
    await pending.catch(() => undefined);
    expect(outcome).toBeInstanceOf(DOMException);
    expect(sends).toBe(0);
  });

  test('pinned POST can fall back after confirmed connection refusal', async () => {
    let received = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => { received++; response.end('ok'); });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test listener');
      const result = await guardedFetch(`http://test.internal:${address.port}/`, { method: 'POST', body: '{}' }, {
        surface: 'test', allowHttp: true, allowPrivate: false, blockMode: 'metadata-only', redirectPolicy: 'none',
        lookupImpl: lookupReturning(['::1', '127.0.0.1']), timeoutMs: 1000,
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.status).toBe(200);
      expect(received).toBe(1);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test('pinned POST never replays a request after an ambiguous response failure', async () => {
    let received = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        received++;
        if (received === 1) request.socket.destroy();
        else response.end('ok');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test listener');
      const outcome = await guardedFetch(`http://test.internal:${address.port}/`, { method: 'POST', body: '{}' }, {
        surface: 'test', allowHttp: true, allowPrivate: false, blockMode: 'metadata-only', redirectPolicy: 'none',
        lookupImpl: lookupReturning(['127.0.0.1', '127.0.0.1']), timeoutMs: 1000,
      }).then(() => null, (err: unknown) => err);
      expect(outcome).toBeInstanceOf(Error);
      expect(received).toBe(1);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test('webhook policy follows same-origin 307 and re-validates the hop', async () => {
    const calls: string[] = [];
    const senderImpl: GuardedSender = async (req) => {
      calls.push(req.url);
      expect(req.addresses).toEqual([PUBLIC_V4]);
      return req.url.endsWith('/wa') ? senderResponse(307, { location: '/wa2' }) : senderResponse(200, { body: 'ok' });
    };
    const res = await guardedFetch(
      'https://hooks.example.com/wa',
      { method: 'POST', headers: { 'X-WA-Signature-256': 'sig' }, body: '{}' },
      { ...baseOpts, senderImpl, redirectPolicy: 'webhook', maxRedirects: 3 },
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.status).toBe(200);
      expect(res.finalUrl).toBe('https://hooks.example.com/wa2');
      expect(res.redirectCount).toBe(1);
    }
    expect(calls).toEqual(['https://hooks.example.com/wa', 'https://hooks.example.com/wa2']);
  });

  test('webhook policy blocks cross-origin redirects and method-changing 301/302/303', async () => {
    for (const [status, location] of [
      [307, 'https://other.example.com/wa'],
      [308, 'https://169.254.169.254/latest/meta-data'],
      [301, '/wa2'],
      [302, '/wa2'],
      [303, '/wa2'],
    ] as const) {
      const senderImpl: GuardedSender = async () => senderResponse(status, { location });
      const res = await guardedFetch(
        'https://hooks.example.com/wa',
        { method: 'POST', body: '{}' },
        { ...baseOpts, senderImpl, redirectPolicy: 'webhook', maxRedirects: 3 },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('redirect_blocked');
    }
  });

  test('redirect loops and hop overflow fail closed', async () => {
    const loop = await guardedFetch(
      'https://hooks.example.com/a',
      { method: 'POST', body: '{}' },
      { ...baseOpts, senderImpl: loopSender, redirectPolicy: 'webhook', maxRedirects: 5 },
    );
    expect(loop.ok).toBe(false);
    if (!loop.ok) expect(loop.reason).toBe('too_many_redirects');

    let hop = 0;
    const chainSender: GuardedSender = async () => senderResponse(307, { location: `/h${++hop}` });
    const chain = await guardedFetch(
      'https://hooks.example.com/h0',
      { method: 'POST', body: '{}' },
      { ...baseOpts, senderImpl: chainSender, redirectPolicy: 'webhook', maxRedirects: 2 },
    );
    expect(chain.ok).toBe(false);
    if (!chain.ok) expect(chain.reason).toBe('too_many_redirects');
  });

  test('DNS rebinding between hops is caught: hop 2 resolves private and never sends', async () => {
    let lookups = 0;
    const rebindingLookup: DnsLookup = async () => (++lookups === 1 ? [PUBLIC_V4] : ['169.254.169.254']);
    let sends = 0;
    const senderImpl: GuardedSender = async () => {
      sends += 1;
      return senderResponse(307, { location: '/wa2' });
    };
    const res = await guardedFetch(
      'https://hooks.example.com/wa',
      { method: 'POST', body: '{}' },
      { ...baseOpts, lookupImpl: rebindingLookup, senderImpl, redirectPolicy: 'webhook', maxRedirects: 3 },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('dns_private_address');
    expect(sends).toBe(1);
  });

  test('media policy follows cross-origin GET redirects, strips sensitive headers, validates every hop', async () => {
    const seenHeaders: Record<string, string>[] = [];
    const senderImpl: GuardedSender = async (req) => {
      seenHeaders.push(req.headers);
      return new URL(req.url).hostname === 'cdn.example.com'
        ? senderResponse(200, { body: 'img' })
        : senderResponse(302, { location: 'https://cdn.example.com/img.png' });
    };
    const res = await guardedFetch(
      'https://media.example.com/img.png',
      { method: 'GET', headers: { Authorization: ['Bearer', 'test', 'token'].join(' '), Accept: 'image/*' } },
      { ...baseOpts, senderImpl, redirectPolicy: 'media', maxRedirects: 5 },
    );
    expect(res.ok).toBe(true);
    expect(seenHeaders[0]?.Authorization).toBe(['Bearer', 'test', 'token'].join(' '));
    expect(seenHeaders[1]?.Authorization).toBeUndefined();
    expect(seenHeaders[1]?.Accept).toBe('image/*');
  });

  test('media policy blocks redirect to private host and https downgrade', async () => {
    for (const location of ['https://169.254.169.254/x', 'http://cdn.example.com/img.png', 'https://user:pass@cdn.example.com/img.png']) {
      const senderImpl: GuardedSender = async () => senderResponse(302, { location });
      const res = await guardedFetch(
        'https://media.example.com/img.png',
        { method: 'GET' },
        { ...baseOpts, senderImpl, redirectPolicy: 'media', maxRedirects: 5 },
      );
      expect(res.ok).toBe(false);
    }
  });

  test('none policy rejects any redirect', async () => {
    const res = await guardedFetch(
      'https://hooks.example.com/wa',
      { method: 'POST', body: '{}' },
      { ...baseOpts, senderImpl: elsewhereSender, redirectPolicy: 'none' },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('redirect_blocked');
  });

  test('sender only ever receives validated public addresses (pinning seam)', async () => {
    const received: string[][] = [];
    const senderImpl: GuardedSender = async (req) => {
      received.push(req.addresses);
      return senderResponse(200);
    };
    const res = await guardedFetch(
      'https://hooks.example.com/wa',
      { method: 'POST', body: '{}' },
      { ...baseOpts, lookupImpl: lookupReturning([PUBLIC_V6, PUBLIC_V4]), senderImpl, redirectPolicy: 'webhook' },
    );
    expect(res.ok).toBe(true);
    expect(received).toEqual([[PUBLIC_V6, PUBLIC_V4]]);
  });
});

describe('readBodyCapped + observability', () => {
  test('readBodyCapped aborts as soon as the cap is exceeded', async () => {
    let yielded = 0;
    const body = (async function* () {
      for (let i = 0; i < 10; i++) {
        yielded += 1;
        yield new Uint8Array(100);
      }
    })();
    let capError: unknown;
    try {
      await readBodyCapped(body, 250);
    } catch (err) {
      capError = err;
    }
    expect(capError instanceof Error && /exceeds/.test(capError.message)).toBe(true);
    expect(yielded).toBeLessThan(10);
  });

  test('reportSsrfBlock logs reason + host only, never path/query/credentials', () => {
    const lines: string[] = [];
    reportSsrfBlock('webhook', 'dns_private_address', 'hooks.example.com', (line) => lines.push(line));
    expect(lines.length).toBe(1);
    const parsed: Record<string, unknown> = JSON.parse(lines[0] ?? '{}');
    expect(parsed.event).toBe('ssrf_blocked');
    expect(parsed.surface).toBe('webhook');
    expect(parsed.reason).toBe('dns_private_address');
    expect(parsed.host).toBe('hooks.example.com');
    expect(lines[0]).not.toContain('token');
    expect(lines[0]).not.toContain('?');
  });

  test('guardedFetch reports blocked attempts through the sink', async () => {
    const lines: string[] = [];
    const res = await guardedFetch(
      `https://hooks.example.com/wa?token=${['super', 'secret', 'value'].join('-')}`,
      { method: 'POST', body: '{}' },
      {
        surface: 'webhook',
        allowPrivate: false,
        lookupImpl: lookupReturning(['10.0.0.5']),
        senderImpl: async () => senderResponse(200),
        redirectPolicy: 'webhook',
        logSink: (line) => lines.push(line),
      },
    );
    expect(res.ok).toBe(false);
    expect(lines.length).toBe(1);
    expect(lines[0]).not.toContain(['super', 'secret', 'value'].join('-'));
    expect(lines[0]).toContain('dns_private_address');
  });
});
