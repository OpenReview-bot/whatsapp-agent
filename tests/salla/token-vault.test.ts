import { describe, expect, it } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { REDACTED, SallaCryptoError, decryptToken, encryptToken, redactSecrets } from '../../src/salla/security/token-vault';

const keyHex = () => randomBytes(32).toString('hex');
const token = () => ['eyJ', randomBytes(24).toString('base64url')].join('');

function cryptoCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof SallaCryptoError ? error.code : 'other';
  }
  return undefined;
}

/** Flips one hex digit of the chosen part of a `v1:iv:tag:ct` string. */
function flip(encoded: string, part: 1 | 2 | 3): string {
  const parts = encoded.split(':');
  const target = parts[part] ?? '';
  const first = target[0] === 'a' ? 'b' : 'a';
  parts[part] = `${first}${target.slice(1)}`;
  return parts.join(':');
}

describe('Salla token vault (spec 02 §2)', () => {
  it('round-trips a token in the v1 wire format with a fresh IV each time', () => {
    const key = keyHex();
    const plaintext = token();
    const a = encryptToken(plaintext, key, '123');
    const b = encryptToken(plaintext, key, '123');
    expect(a).toMatch(/^v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(a).not.toBe(b);
    expect(decryptToken(a, key, '123')).toBe(plaintext);
    expect(decryptToken(b, key, '123')).toBe(plaintext);
  });

  it('rejects a key that is not 64 hex characters', () => {
    expect(cryptoCode(() => encryptToken(token(), 'abcd'))).toBe('INVALID_KEY');
    expect(cryptoCode(() => encryptToken(token(), `${keyHex().slice(0, 63)}g`))).toBe('INVALID_KEY');
    expect(cryptoCode(() => decryptToken('v1:a:b:c', ''))).toBe('INVALID_KEY');
  });

  it('rejects an empty plaintext', () => {
    expect(cryptoCode(() => encryptToken('', keyHex()))).toBe('EMPTY_PLAINTEXT');
  });

  it('fails authentication on a tampered IV, tag or ciphertext without partial output', () => {
    const key = keyHex();
    const sealed = encryptToken(token(), key, '9');
    for (const part of [1, 2, 3] as const) {
      expect(cryptoCode(() => decryptToken(flip(sealed, part), key, '9'))).toBe('DECRYPT_FAILED');
    }
  });

  it('fails on a wrong key, a wrong merchant binding or a malformed string', () => {
    const key = keyHex();
    const sealed = encryptToken(token(), key, '111');
    expect(cryptoCode(() => decryptToken(sealed, keyHex(), '111'))).toBe('DECRYPT_FAILED');
    expect(cryptoCode(() => decryptToken(sealed, key, '222'))).toBe('DECRYPT_FAILED');
    for (const bad of ['', 'v2:aa:bb:cc', sealed.replace(/^v1:/, ''), `${sealed}:extra`, 'v1:zz:zz:zz', 'REVOKED']) {
      expect(cryptoCode(() => decryptToken(bad, key, '111'))).toBe('DECRYPT_FAILED');
    }
  });
});

describe('redactSecrets (spec 02 §2.2)', () => {
  it('masks tokens, secrets and authorization at any depth, case-insensitively', () => {
    const access = token();
    const refresh = token();
    const input = {
      event: 'app.store.authorize',
      data: { access_token: access, refresh_token: refresh, scope: 'offline_access' },
      headers: { Authorization: `Bearer ${access}`, 'X-Salla-Signature': 'ab'.repeat(32) },
      env: { SALLA_WEBHOOK_SECRET: 'whsec' },
      list: [{ accessToken: access }],
    };
    const out = redactSecrets(input);
    const text = JSON.stringify(out);
    expect(text).not.toContain(access);
    expect(text).not.toContain(refresh);
    expect(text).not.toContain('whsec');
    expect(text).toContain('offline_access');
    expect(text).toContain(REDACTED);
    // The input is left untouched.
    expect(input.data.access_token).toBe(access);
  });

  it('masks bearer credentials inside free text and error messages', () => {
    const access = token();
    const out = redactSecrets({ error: new Error(`HTTP 401 for Bearer ${access}`), note: `Authorization: Bearer ${access}` });
    expect(JSON.stringify(out)).not.toContain(access);
  });

  it('survives cycles and very deep values', () => {
    const cyclic: Record<string, unknown> = { name: 'x' };
    cyclic.self = cyclic;
    expect(JSON.stringify(redactSecrets(cyclic))).toContain(REDACTED);
    let deep: Record<string, unknown> = { access_token: 'x' };
    for (let i = 0; i < 50; i += 1) deep = { child: deep };
    expect(() => JSON.stringify(redactSecrets(deep))).not.toThrow();
  });
});
