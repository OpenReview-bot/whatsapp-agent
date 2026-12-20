import { describe, expect, it } from 'bun:test';
import {
  createLinkPreviewResolver,
  detectFirstUrl,
  parseLinkPreviewHtml,
  sanitizePreviewText,
  type LinkPreviewResolver,
} from '../src/agent/link-preview';
import type { GuardedSender, GuardedSenderResponse } from '../src/security/ssrf-guard';

// #503: link previews on outbound text. The preview fetch is an outbound
// surface: it must ride guardedFetch (pinned DNS, bounded redirects), stay
// inside a small time/size budget, sanitize untrusted page metadata, and
// never block the send it decorates.

const PUBLIC_IP = '93.184.216.34';
const publicLookup = async (): Promise<string[]> => [PUBLIC_IP];

function bodyOf(text: string | Buffer): AsyncIterable<Uint8Array> {
  const bytes = typeof text === 'string' ? Buffer.from(text) : text;
  return {
    [Symbol.asyncIterator]() {
      let sent = false;
      return {
        next: async () => {
          if (sent) return { done: true, value: undefined };
          sent = true;
          return { done: false, value: bytes };
        },
        return: async () => ({ done: true, value: undefined }),
      };
    },
  };
}

function response(status: number, body: string | Buffer, headers: Record<string, string> = {}): GuardedSenderResponse {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null }, body: bodyOf(body) };
}

const HTML = (head: string) => `<!doctype html><html><head>${head}</head><body>hi</body></html>`;
const OG_PAGE = HTML(
  '<meta property="og:title" content="Spring Sale">'
  + '<meta property="og:description" content="Up to 40% off">'
  + '<meta property="og:image" content="/img/hero.jpg">',
);

function resolverWith(sender: GuardedSender, overrides: Record<string, unknown> = {}): LinkPreviewResolver {
  return createLinkPreviewResolver({
    enabled: () => true,
    transport: 'baileys',
    guarded: { lookupImpl: publicLookup, senderImpl: sender },
    ...overrides,
  });
}

describe('detectFirstUrl (#503)', () => {
  it('finds the first URL and keeps the exact matched text', () => {
    const found = detectFirstUrl('شوف العرض https://shop.example.com/sale?x=1 وبعدين https://other.example.com');
    expect(found?.url).toBe('https://shop.example.com/sale?x=1');
    expect(found?.matchedText).toBe('https://shop.example.com/sale?x=1');
  });

  it('trims trailing sentence punctuation and unmatched closing brackets', () => {
    expect(detectFirstUrl('افتح (https://example.com/a).')?.url).toBe('https://example.com/a');
    expect(detectFirstUrl('الرابط: https://example.com/a_(b), تمام')?.url).toBe('https://example.com/a_(b)');
  });

  it('accepts uppercase schemes and plain http detection', () => {
    expect(detectFirstUrl('HTTPS://EXAMPLE.COM/x')?.url).toBe('https://example.com/x');
    expect(detectFirstUrl('http://example.com/x')?.matchedText).toBe('http://example.com/x');
  });

  it('returns null when there is no usable URL', () => {
    expect(detectFirstUrl('مفيش روابط هنا')).toBeNull();
    expect(detectFirstUrl('www.example.com بدون scheme')).toBeNull();
    expect(detectFirstUrl('https://')).toBeNull();
  });

  it('stays linear on adversarial long input', () => {
    const hostile = `${'https://'.repeat(4000)}${'('.repeat(4000)}${'a'.repeat(4000)}`;
    const started = performance.now();
    detectFirstUrl(hostile);
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe('parseLinkPreviewHtml (#503)', () => {
  it('reads Open Graph metadata and resolves the image against the page URL', () => {
    const parsed = parseLinkPreviewHtml(OG_PAGE, 'https://shop.example.com/sale');
    expect(parsed.title).toBe('Spring Sale');
    expect(parsed.description).toBe('Up to 40% off');
    expect(parsed.imageUrl).toBe('https://shop.example.com/img/hero.jpg');
  });

  it('falls back to twitter cards, meta description, then the title element', () => {
    const parsed = parseLinkPreviewHtml(
      HTML('<meta name="twitter:description" content="Tw desc"><title>Doc &amp; Title</title>'),
      'https://example.com/',
    );
    expect(parsed.title).toBe('Doc & Title');
    expect(parsed.description).toBe('Tw desc');
  });

  it('handles attribute order, single quotes, and case-insensitive tags', () => {
    const parsed = parseLinkPreviewHtml(
      HTML("<META content='Reversed' property='og:title'><meta name=description content=Plain>"),
      'https://example.com/',
    );
    expect(parsed.title).toBe('Reversed');
    expect(parsed.description).toBe('Plain');
  });

  it('sanitizes control characters, collapses whitespace, and caps lengths', () => {
    const parsed = parseLinkPreviewHtml(
      HTML(`<meta property="og:title" content="  A\u0007  B\n\n${'x'.repeat(500)}">`),
      'https://example.com/',
    );
    expect(parsed.title?.startsWith('A B')).toBe(true);
    expect(parsed.title?.length).toBeLessThanOrEqual(200);
    expect(parsed.title).not.toContain('\u0007');
  });

  it('decodes numeric entities and drops unknown ones safely', () => {
    expect(sanitizePreviewText('Caf&#233; &#x1F600; &bogus; &amp;', 100)).toBe('Café 😀 &bogus; &');
  });

  it('stays linear on adversarial markup built from partial tag prefixes', () => {
    const hostile = `<meta property="og:title" content="${'<met'.repeat(3000)}${'a'.repeat(3000)}`;
    const started = performance.now();
    parseLinkPreviewHtml(hostile, 'https://example.com/');
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe('link preview resolver (#503)', () => {
  it('attaches a preview fetched through the guarded path', async () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
    const seen: string[] = [];
    const resolver = resolverWith(async (req) => {
      seen.push(req.url);
      if (req.url.endsWith('/img/hero.jpg')) return response(200, jpeg, { 'content-type': 'image/jpeg' });
      return response(200, OG_PAGE, { 'content-type': 'text/html; charset=utf-8' });
    });
    const outcome = await resolver.resolve('العرض هنا https://shop.example.com/sale');
    expect(outcome.kind).toBe('attached');
    if (outcome.kind !== 'attached') throw new Error('expected attached');
    expect(outcome.preview.matchedText).toBe('https://shop.example.com/sale');
    expect(outcome.preview.canonicalUrl).toBe('https://shop.example.com/sale');
    expect(outcome.preview.title).toBe('Spring Sale');
    expect(outcome.preview.description).toBe('Up to 40% off');
    expect(outcome.preview.jpegThumbnail?.equals(jpeg)).toBe(true);
    expect(seen).toEqual(['https://shop.example.com/sale', 'https://shop.example.com/img/hero.jpg']);
  });

  it('uses the post-redirect URL as canonical', async () => {
    const resolver = resolverWith(async (req) => {
      if (req.url.includes('/old')) return response(302, '', { location: 'https://shop.example.com/new' });
      return response(200, HTML('<title>New</title>'), { 'content-type': 'text/html' });
    });
    const outcome = await resolver.resolve('https://shop.example.com/old');
    expect(outcome.kind).toBe('attached');
    if (outcome.kind === 'attached') expect(outcome.preview.canonicalUrl).toBe('https://shop.example.com/new');
  });

  it('blocks private literal URLs without connecting', async () => {
    let calls = 0;
    const resolver = resolverWith(async () => { calls += 1; return response(200, OG_PAGE); });
    const outcome = await resolver.resolve('http://169.254.169.254/latest/meta-data/');
    expect(outcome).toEqual({ kind: 'skipped', reason: 'blocked' });
    expect(calls).toBe(0);
  });

  it('blocks redirects into private space', async () => {
    const resolver = resolverWith(async () => response(302, '', { location: 'https://10.0.0.5/admin' }));
    const outcome = await resolver.resolve('https://shop.example.com/sale');
    expect(outcome).toEqual({ kind: 'skipped', reason: 'blocked' });
  });

  it('fails closed when DNS answers with a private address (rebinding)', async () => {
    let calls = 0;
    const resolver = resolverWith(
      async () => { calls += 1; return response(200, OG_PAGE); },
      { guarded: { lookupImpl: async () => ['127.0.0.1'], senderImpl: async () => { calls += 1; return response(200, OG_PAGE); } } },
    );
    const outcome = await resolver.resolve('https://shop.example.com/sale');
    expect(outcome).toEqual({ kind: 'skipped', reason: 'blocked' });
    expect(calls).toBe(0);
  });

  it('never throws on fetch failure, HTTP errors, or non-HTML content', async () => {
    const throwing = resolverWith(async () => { throw new Error('boom'); });
    expect(await throwing.resolve('https://shop.example.com/x')).toEqual({ kind: 'skipped', reason: 'fetch_failed' });
    const fiveHundred = resolverWith(async () => response(500, 'err', { 'content-type': 'text/html' }));
    expect(await fiveHundred.resolve('https://shop.example.com/x')).toEqual({ kind: 'skipped', reason: 'fetch_failed' });
    const pdf = resolverWith(async () => response(200, '%PDF-1.4', { 'content-type': 'application/pdf' }));
    expect(await pdf.resolve('https://shop.example.com/x')).toEqual({ kind: 'skipped', reason: 'unsupported_content' });
    const bare = resolverWith(async () => response(200, HTML(''), { 'content-type': 'text/html' }));
    expect(await bare.resolve('https://shop.example.com/x')).toEqual({ kind: 'skipped', reason: 'no_metadata' });
  });

  it('skips without fetching when disabled or when the text has no URL', async () => {
    let calls = 0;
    const sender: GuardedSender = async () => { calls += 1; return response(200, OG_PAGE); };
    const disabled = resolverWith(sender, { enabled: () => false });
    expect(await disabled.resolve('https://shop.example.com/x')).toEqual({ kind: 'skipped', reason: 'disabled' });
    const enabled = resolverWith(sender);
    expect(await enabled.resolve('رسالة عادية')).toEqual({ kind: 'skipped', reason: 'no_url' });
    expect(calls).toBe(0);
  });

  it('caches successes and failures, and dedupes concurrent resolves', async () => {
    let calls = 0;
    const resolver = resolverWith(async (req) => {
      if (req.url.endsWith('/sale')) calls += 1;
      return response(200, OG_PAGE, { 'content-type': 'text/html' });
    });
    const [a, b] = await Promise.all([
      resolver.resolve('https://shop.example.com/sale'),
      resolver.resolve('شوف https://shop.example.com/sale دلوقتي'),
    ]);
    expect(a.kind).toBe('attached');
    expect(b.kind).toBe('attached');
    expect(calls).toBe(1);
    await resolver.resolve('https://shop.example.com/sale');
    expect(calls).toBe(1);

    let failCalls = 0;
    const failing = resolverWith(async () => { failCalls += 1; return response(500, 'x'); });
    await failing.resolve('https://shop.example.com/down');
    await failing.resolve('https://shop.example.com/down');
    expect(failCalls).toBe(1);
  });

  it('expires cache entries after their TTL', async () => {
    let now = 1_000_000;
    let calls = 0;
    const resolver = resolverWith(
      async (req) => {
        if (req.url.endsWith('/sale')) calls += 1;
        return response(200, OG_PAGE, { 'content-type': 'text/html' });
      },
      { now: () => now, cacheTtlMs: 1_000 },
    );
    await resolver.resolve('https://shop.example.com/sale');
    now += 1_001;
    await resolver.resolve('https://shop.example.com/sale');
    expect(calls).toBe(2);
  });

  it('omits oversized or non-JPEG thumbnails but still attaches metadata', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(32, 2)]);
    const bigJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200_000, 3)]);
    for (const image of [png, bigJpeg]) {
      const resolver = resolverWith(async (req) => (req.url.endsWith('.jpg')
        ? response(200, image, { 'content-type': 'image/jpeg' })
        : response(200, OG_PAGE, { 'content-type': 'text/html' })));
      const outcome = await resolver.resolve('https://shop.example.com/sale');
      expect(outcome.kind).toBe('attached');
      if (outcome.kind === 'attached') expect(outcome.preview.jpegThumbnail).toBeUndefined();
    }
  });

  it('bounds the whole resolution by its time budget', async () => {
    const resolver = resolverWith(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return response(200, OG_PAGE, { 'content-type': 'text/html' });
      },
      { budgetMs: 60 },
    );
    const started = performance.now();
    const outcome = await resolver.resolve('https://shop.example.com/slow');
    expect(outcome).toEqual({ kind: 'skipped', reason: 'timeout' });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('Meta transport defers to Meta-side preview generation without fetching', async () => {
    let calls = 0;
    const resolver = resolverWith(
      async () => { calls += 1; return response(200, OG_PAGE); },
      { transport: 'meta' },
    );
    expect(await resolver.resolve('https://shop.example.com/sale')).toEqual({ kind: 'meta_preview' });
    expect(calls).toBe(0);
  });

  it('logs the outcome with host only, never the URL path or text', async () => {
    const lines: string[] = [];
    const resolver = resolverWith(
      async () => response(200, OG_PAGE, { 'content-type': 'text/html' }),
      { logSink: (line: string) => { lines.push(line); } },
    );
    await resolver.resolve('سر https://shop.example.com/sale?token=abc123');
    const joined = lines.join('\n');
    expect(joined).toContain('link_preview');
    expect(joined).not.toContain('abc123');
    expect(joined).not.toContain('سر');
  });
});
