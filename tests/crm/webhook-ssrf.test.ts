import { describe, expect, test } from 'bun:test';
import {
  checkWebhookUrl,
  checkWebhookUrlDeliverable,
  deliverWebhookEvent,
  isPrivateOrReservedIp,
  type WebhookDnsLookup,
} from '../../src/crm/webhook-dispatcher';

import { createBoundedDnsLookup } from '../../src/security/ssrf-guard';

const SECRET = ['test', 'webhook', 'secret'].join('-');
const PUBLIC_V4 = '93.184.216.34';

const lookupReturning =
  (addresses: string[], expectedHost = 'hooks.example.com'): WebhookDnsLookup =>
  async (hostname) => {
    expect(hostname).toBe(expectedHost);
    return addresses;
  };

// The guard drives fetch with redirect: 'manual' and judges every hop
// itself; this endpoint tries to bounce the delivery to the metadata IP.
const redirectingFetch: typeof fetch = async () => {
  return new Response(null, { status: 302, headers: { Location: 'https://169.254.169.254/latest/meta-data' } });
};

describe('webhook SSRF DNS guard (#412)', () => {
  test('isPrivateOrReservedIp blocks special-purpose IPv4 space (RFC 6890)', () => {
    for (const ip of [
      '0.0.0.0',
      '0.1.2.3',
      '10.1.2.3',
      '100.64.0.1',
      '100.127.255.255',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.1',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
    ]) {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    }
  });

  test('isPrivateOrReservedIp allows public IPv4 space', () => {
    for (const ip of [
      PUBLIC_V4,
      '8.8.8.8',
      '100.63.255.255',
      '100.128.0.1',
      '172.15.255.255',
      '172.32.0.1',
      '192.169.0.1',
      '223.255.255.1',
    ]) {
      expect(isPrivateOrReservedIp(ip)).toBe(false);
    }
  });

  test('isPrivateOrReservedIp blocks IPv6 loopback/ULA/link-local and mapped/transition embeddings', () => {
    for (const ip of [
      '::',
      '::1',
      'fe80::1',
      'febf::1',
      'fc00::1',
      'fd12:3456::1',
      'ff02::1',
      '100::1',
      '2001:db8::1',
      '2001:2::1',
      '2001:20::1',
      // IPv4-mapped, dotted and WHATWG-normalized hex spellings
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
      '::ffff:10.0.0.5',
      // 6to4 embedding a private IPv4
      '2002:a9fe:a9fe::',
      '2002:7f00:1::',
      // NAT64 (well-known and local-use) and Teredo prefixes
      '64:ff9b::a9fe:a9fe',
      '64:ff9b:1::1',
      '2001::1',
      '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    ]) {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    }
  });

  test('isPrivateOrReservedIp allows public IPv6 and public embeddings', () => {
    for (const ip of [
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
      '::ffff:808:808',
      '2002:808:808::',
    ]) {
      expect(isPrivateOrReservedIp(ip)).toBe(false);
    }
  });

  test('isPrivateOrReservedIp fails closed on unparseable input', () => {
    for (const ip of ['', 'not-an-ip', '999.1.1.1', '1.2.3', '::ffff:999.1.1.1', '12345::', 'fe80::1::2']) {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    }
  });

  test('checkWebhookUrl literal fast path blocks mapped/transition and internal names', () => {
    for (const url of [
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:7f00:1]/hook',
      'https://[2002:a9fe:a9fe::]/hook',
      'https://[64:ff9b::a9fe:a9fe]/hook',
      'https://[2001::1]/hook',
      'https://[fe80::1]/hook',
      'https://[fd00::1]/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://100.64.1.1/hook',
      'https://localhost./hook',
      'https://foo.localhost/hook',
      'https://svc.internal/hook',
      'https://printer.local/hook',
    ]) {
      expect(checkWebhookUrl(url, { allowPrivate: false }).ok).toBe(false);
    }
    expect(checkWebhookUrl('https://[2606:4700:4700::1111]/hook', { allowPrivate: false }).ok).toBe(true);
    expect(checkWebhookUrl('https://hooks.example.com/wa', { allowPrivate: false }).ok).toBe(true);
  });

  test('checkWebhookUrlDeliverable rejects a public name resolving to any non-public address', async () => {
    const url = 'https://hooks.example.com/wa';
    expect(
      (await checkWebhookUrlDeliverable(url, { allowPrivate: false, lookupImpl: lookupReturning([PUBLIC_V4]) })).ok,
    ).toBe(true);
    expect(
      (await checkWebhookUrlDeliverable(url, { allowPrivate: false, lookupImpl: lookupReturning(['169.254.169.254']) }))
        .ok,
    ).toBe(false);
    expect(
      (
        await checkWebhookUrlDeliverable(url, {
          allowPrivate: false,
          lookupImpl: lookupReturning([PUBLIC_V4, '10.0.0.5']),
        })
      ).ok,
    ).toBe(false);
    expect(
      (await checkWebhookUrlDeliverable(url, { allowPrivate: false, lookupImpl: lookupReturning(['::ffff:7f00:1']) })).ok,
    ).toBe(false);
    expect((await checkWebhookUrlDeliverable(url, { allowPrivate: false, lookupImpl: lookupReturning([]) })).ok).toBe(
      false,
    );
    expect(
      (
        await checkWebhookUrlDeliverable(url, {
          allowPrivate: false,
          lookupImpl: async () => {
            throw new Error('ENOTFOUND');
          },
        })
      ).ok,
    ).toBe(false);
  });

  test('checkWebhookUrlDeliverable classifies IP literals without a DNS lookup', async () => {
    let lookupCalls = 0;
    const trackingLookup: WebhookDnsLookup = async () => {
      lookupCalls += 1;
      throw new Error('lookup must not run for IP literals');
    };
    expect(
      (await checkWebhookUrlDeliverable(`https://${PUBLIC_V4}/hook`, { allowPrivate: false, lookupImpl: trackingLookup }))
        .ok,
    ).toBe(true);
    expect(
      (await checkWebhookUrlDeliverable('https://127.0.0.1/hook', { allowPrivate: false, lookupImpl: trackingLookup })).ok,
    ).toBe(false);
    expect(lookupCalls).toBe(0);
  });

  test('createBoundedDnsLookup enforces deadline and concurrency cap', async () => {
    const stalled = createBoundedDnsLookup(
      () => new Promise<string[]>(() => undefined),
      { timeoutMs: 25, maxConcurrency: 1, maxQueue: 1 },
    );
    let timeoutErr: unknown;
    try {
      await stalled('hooks.example.com');
    } catch (err) {
      timeoutErr = err;
    }
    expect(timeoutErr).toBeInstanceOf(Error);
    expect(timeoutErr instanceof Error ? timeoutErr.message : '').toMatch(/timed out/i);

    let inFlight = 0;
    let peak = 0;
    const bounded = createBoundedDnsLookup(
      async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
        return [PUBLIC_V4];
      },
      { timeoutMs: 500, maxConcurrency: 2, maxQueue: 4 },
    );
    const results = await Promise.all([
      bounded('a.example.com'),
      bounded('b.example.com'),
      bounded('c.example.com'),
      bounded('d.example.com'),
    ]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(results).toEqual([[PUBLIC_V4], [PUBLIC_V4], [PUBLIC_V4], [PUBLIC_V4]]);
  });

  test('deliverWebhookEvent refuses delivery when DNS resolves private and never calls fetch', async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response('ok', { status: 200 });
    };
    const result = await deliverWebhookEvent({ url: 'https://hooks.example.com/wa' }, SECRET, 'webhook.test', {}, {
      fetchImpl,
      lookupImpl: lookupReturning(['169.254.169.254']),
      allowPrivate: false,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Private');
    expect(fetchCalls).toBe(0);
  });

  test('deliverWebhookEvent refuses a literal private URL without calling fetch', async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response('ok', { status: 200 });
    };
    const result = await deliverWebhookEvent({ url: 'https://[::ffff:7f00:1]/hook' }, SECRET, 'webhook.test', {}, {
      fetchImpl,
      allowPrivate: false,
    });
    expect(result.ok).toBe(false);
    expect(fetchCalls).toBe(0);
  });

  test('deliverWebhookEvent delivers to a public host with manual redirect handling', async () => {
    let capturedInit: RequestInit | undefined;
    const fetchImpl: typeof fetch = async (_url, init) => {
      capturedInit = init;
      return new Response('ok', { status: 200 });
    };
    const result = await deliverWebhookEvent({ url: 'https://hooks.example.com/wa' }, SECRET, 'webhook.test', {}, {
      fetchImpl,
      lookupImpl: lookupReturning([PUBLIC_V4]),
      allowPrivate: false,
    });
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    // Redirects are handled by the guard hop-by-hop, never by fetch itself.
    expect(capturedInit?.redirect).toBe('manual');
  });

  test('deliverWebhookEvent fails the delivery when the endpoint redirects cross-origin', async () => {
    const result = await deliverWebhookEvent({ url: 'https://hooks.example.com/wa' }, SECRET, 'webhook.test', {}, {
      fetchImpl: redirectingFetch,
      lookupImpl: lookupReturning([PUBLIC_V4]),
      allowPrivate: false,
    });
    expect(result.ok).toBe(false);
    expect(result.blockReason).toBe('redirect_blocked');
  });

  test('checkWebhookUrl rejects credentialed and encoded-IP URLs', () => {
    for (const url of [
      'https://user:pass@hooks.example.com/wa',
      'https://2130706433/hook',
      'https://0x7f000001/hook',
      'https://router.home.arpa/hook',
    ]) {
      expect(checkWebhookUrl(url, { allowPrivate: false }).ok).toBe(false);
    }
    const credentialed = checkWebhookUrl('https://user:pass@hooks.example.com/wa', { allowPrivate: false });
    expect(credentialed.ok).toBe(false);
    if (!credentialed.ok) expect(credentialed.message).toContain('credentials');
  });

  test('deliverWebhookEvent follows a same-origin 307 after re-validating DNS', async () => {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      expect(init?.redirect).toBe('manual');
      const href = url instanceof Request ? url.url : url.toString();
      seen.push(href);
      return href.endsWith('/wa')
        ? new Response(null, { status: 307, headers: { Location: '/wa2' } })
        : new Response('ok', { status: 200 });
    };
    let lookups = 0;
    const countingLookup: WebhookDnsLookup = async () => {
      lookups += 1;
      return [PUBLIC_V4];
    };
    const result = await deliverWebhookEvent({ url: 'https://hooks.example.com/wa' }, SECRET, 'webhook.test', {}, {
      fetchImpl,
      lookupImpl: countingLookup,
      allowPrivate: false,
    });
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(seen).toEqual(['https://hooks.example.com/wa', 'https://hooks.example.com/wa2']);
    expect(lookups).toBe(2);
  });

  test('deliverWebhookEvent blocks 301 and cross-origin 307 bounces', async () => {
    for (const [status, location] of [
      [301, '/wa2'],
      [307, 'https://other.example.com/wa'],
      [302, 'https://169.254.169.254/latest/meta-data'],
    ] as const) {
      const fetchImpl: typeof fetch = async () => new Response(null, { status, headers: { Location: location } });
      const result = await deliverWebhookEvent({ url: 'https://hooks.example.com/wa' }, SECRET, 'webhook.test', {}, {
        fetchImpl,
        lookupImpl: lookupReturning([PUBLIC_V4]),
        allowPrivate: false,
      });
      expect(result.ok).toBe(false);
      expect(result.blockReason).toBe('redirect_blocked');
    }
  });

  test('deliverWebhookEvent reports the DNS block reason category', async () => {
    const result = await deliverWebhookEvent({ url: 'https://hooks.example.com/wa' }, SECRET, 'webhook.test', {}, {
      fetchImpl: async () => new Response('ok', { status: 200 }),
      lookupImpl: lookupReturning(['10.0.0.5']),
      allowPrivate: false,
    });
    expect(result.ok).toBe(false);
    expect(result.blockReason).toBe('dns_private_address');
  });

  test('deliverWebhookEvent pins delivery to the validated addresses via senderImpl', async () => {
    const received: { url: string; addresses: string[]; host: string }[] = [];
    const result = await deliverWebhookEvent({ url: 'https://hooks.example.com/wa' }, SECRET, 'webhook.test', {}, {
      lookupImpl: lookupReturning([PUBLIC_V4]),
      allowPrivate: false,
      senderImpl: async (req) => {
        received.push({ url: req.url, addresses: req.addresses, host: req.host });
        return {
          status: 200,
          headers: { get: () => null },
          body: (async function* () {})(),
        };
      },
    });
    expect(result.ok).toBe(true);
    expect(received).toEqual([{ url: 'https://hooks.example.com/wa', addresses: [PUBLIC_V4], host: 'hooks.example.com' }]);
  });
  // Security-lab probes (#438, 2026-12-16): each of these returned 201 on
  // main's literal-host check and delivery connected. They must fail closed.
  test('lab #438: IPv6 loopback [::1] is rejected at creation and delivery', async () => {
    expect(checkWebhookUrl('https://[::1]/hook', { allowPrivate: false }).ok).toBe(false);
    expect((await checkWebhookUrlDeliverable('https://[::1]/hook', { allowPrivate: false })).ok).toBe(false);
    let fetchCalls = 0;
    const result = await deliverWebhookEvent({ url: 'https://[::1]/hook' }, SECRET, 'webhook.test', {}, {
      fetchImpl: async () => { fetchCalls += 1; return new Response('ok', { status: 200 }); },
      allowPrivate: false,
    });
    expect(result.ok).toBe(false);
    expect(fetchCalls).toBe(0);
  });

  test('lab #438: metadata.google.internal is rejected and never delivered', async () => {
    expect(checkWebhookUrl('https://metadata.google.internal/hook', { allowPrivate: false }).ok).toBe(false);
    let fetchCalls = 0;
    const result = await deliverWebhookEvent({ url: 'https://metadata.google.internal/hook' }, SECRET, 'webhook.test', {}, {
      fetchImpl: async () => { fetchCalls += 1; return new Response('ok', { status: 200 }); },
      lookupImpl: lookupReturning(['169.254.169.254'], 'metadata.google.internal'),
      allowPrivate: false,
    });
    expect(result.ok).toBe(false);
    expect(fetchCalls).toBe(0);
  });

  test('lab #438: a public name resolving to loopback at delivery time is refused', async () => {
    let fetchCalls = 0;
    const result = await deliverWebhookEvent({ url: 'https://hooks.example.com/wa' }, SECRET, 'webhook.test', {}, {
      fetchImpl: async () => { fetchCalls += 1; return new Response('ok', { status: 200 }); },
      lookupImpl: lookupReturning(['::1']),
      allowPrivate: false,
    });
    expect(result.ok).toBe(false);
    expect(result.blockReason).toBe('dns_private_address');
    expect(fetchCalls).toBe(0);
  });
});
