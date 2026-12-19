import { describe, expect, it } from 'bun:test';
import { sanitizeInventedHostLinks } from '../src/security/invented-host-links';

describe('sanitizeInventedHostLinks', () => {
  it('rewrites reserved-TLD and loopback dashboard routes to relative paths', () => {
    const input =
      'Open https://copilot.local/dashboard/overview?tab=1 and http://localhost:3000/chats/42#msg.';
    expect(sanitizeInventedHostLinks(input)).toBe(
      'Open /dashboard/overview?tab=1 and /chats/42#msg.',
    );
  });

  it('rewrites 127.0.0.1 and IPv6 loopback links for known route roots', () => {
    expect(sanitizeInventedHostLinks('See http://127.0.0.1:8080/crm/leads')).toBe(
      'See /crm/leads',
    );
    expect(sanitizeInventedHostLinks('See http://[::1]:8080/settings')).toBe('See /settings');
  });

  it('preserves external URLs, ownOrigin URLs, unknown paths, and code spans', () => {
    const input = [
      'External https://example.com/dashboard',
      'Own https://app.mybrand.com/chats/1',
      'Unknown http://localhost:3000/api/internal',
      'Inline `http://localhost:3000/dashboard`',
      '```bash\ncurl http://localhost:3000/dashboard\n```',
    ].join('\n');

    expect(
      sanitizeInventedHostLinks(input, { ownOrigin: 'https://app.mybrand.com' }),
    ).toBe(input);
  });

  it('runs in linear time on a 100 KB adversarial input (FL-086)', () => {
    const chunk = 'http://localhost:3000/dashboard/a?x=1&y=2 ';
    const large = chunk.repeat(2_600);
    expect(large.length).toBeGreaterThan(100_000);

    const start = performance.now();
    const out = sanitizeInventedHostLinks(large);
    const elapsedMs = performance.now() - start;

    expect(out.startsWith('/dashboard/a?x=1&y=2 ')).toBe(true);
    expect(elapsedMs).toBeLessThan(100);
  });
});
