import { describe, expect, test } from 'bun:test';
import {
  explainMetaError,
  explainMetaHttpFailure,
  formatMessagingLimit,
  parseMessagingLimit,
  parseMetaErrorEnvelope,
  parsePhoneHealth,
  parseQualityRating
} from '../src/transport/meta-error';

describe('Meta error envelope parsing (#413)', () => {
  test('extracts only bounded envelope fields and never the raw message', () => {
    const info = parseMetaErrorEnvelope({
      error: {
        message: 'provider message with sensitive data',
        type: 'OAuthException',
        code: 190,
        error_subcode: 463,
        fbtrace_id: 'AbCdEf123456',
        error_data: { details: 'Session has expired on Tuesday' }
      }
    }, 400);
    expect(info).toEqual({
      httpStatus: 400,
      code: 190,
      subcode: 463,
      fbtraceId: 'AbCdEf123456',
      details: 'Session has expired on Tuesday'
    });
    expect(JSON.stringify(info)).not.toContain('sensitive data');
  });

  test('scrubs details: control characters dropped, phone-like and token-like runs redacted, length capped', () => {
    const tokenLike = ['EAAB', 'x'.repeat(40)].join('');
    const info = parseMetaErrorEnvelope({
      error: {
        code: 131026,
        error_data: { details: `Undeliverable to 201112223333 via ${tokenLike}\nretry\u0007 later ${'y'.repeat(300)}` }
      }
    }, 400);
    expect(info.details).toBeDefined();
    expect(info.details).not.toContain('201112223333');
    expect(info.details).not.toContain(tokenLike);
    expect(info.details).not.toContain('\u0007');
    expect((info.details ?? '').length).toBeLessThanOrEqual(200);
  });

  test('drops malformed fields instead of trusting them', () => {
    const info = parseMetaErrorEnvelope({
      error: { code: 'not-a-number', error_subcode: -5, fbtrace_id: 'bad trace id!!', error_data: { details: 42 } }
    }, 500);
    expect(info).toEqual({ httpStatus: 500 });
    expect(parseMetaErrorEnvelope(null, 502)).toEqual({ httpStatus: 502 });
    expect(parseMetaErrorEnvelope('garbage', 502)).toEqual({ httpStatus: 502 });
    expect(parseMetaErrorEnvelope({ error: 'nope' }, 502)).toEqual({ httpStatus: 502 });
  });
});

describe('Meta error classification (#413)', () => {
  test('auth 190 is fix-your-config on the access token, with subcode-aware summaries', () => {
    const expired = explainMetaError({ httpStatus: 400, code: 190, subcode: 463, fbtraceId: 'trace-1' });
    expect(expired.classification).toBe('fix_config');
    expect(expired.retryable).toBe(false);
    expect(expired.field).toBe('access_token');
    expect(expired.summary).toContain('expired');
    expect(expired.fbtraceId).toBe('trace-1');

    const invalidated = explainMetaError({ httpStatus: 400, code: 190, subcode: 467 });
    expect(invalidated.summary).toContain('invalidated');
    expect(explainMetaError({ httpStatus: 401, code: 190 }).classification).toBe('fix_config');
  });

  test('permissions and missing-object errors point at the setting to fix', () => {
    expect(explainMetaError({ httpStatus: 403, code: 10 })).toMatchObject({
      classification: 'fix_config', field: 'access_token'
    });
    expect(explainMetaError({ httpStatus: 403, code: 131005 })).toMatchObject({
      classification: 'fix_config', field: 'access_token'
    });
    expect(explainMetaError({ httpStatus: 400, code: 100, subcode: 33 })).toMatchObject({
      classification: 'fix_config', field: 'phone_number_id'
    });
    expect(explainMetaError({ httpStatus: 400, code: 131031 })).toMatchObject({
      classification: 'fix_config', field: 'meta_account'
    });
  });

  test('template state errors are fix-your-config on the template', () => {
    const paused = explainMetaError({ httpStatus: 400, code: 132015 });
    expect(paused).toMatchObject({ classification: 'fix_config', field: 'template', retryable: false });
    expect(paused.summary).toContain('paused');
    expect(explainMetaError({ httpStatus: 400, code: 132001 }).summary).toContain('not approved');
    expect(explainMetaError({ httpStatus: 400, code: 132000 })).toMatchObject({
      classification: 'fix_config', field: 'template'
    });
    expect(explainMetaError({ httpStatus: 400, code: 132016 }).summary).toContain('disabled');
  });

  test('rate, tier and temporary errors are retryable', () => {
    for (const code of [4, 130429, 131048, 131056, 80007]) {
      expect(explainMetaError({ httpStatus: 400, code })).toMatchObject({
        classification: 'retryable', retryable: true
      });
    }
    expect(explainMetaError({ httpStatus: 400, code: 131049 }).classification).toBe('retryable');
    expect(explainMetaError({ httpStatus: 500, code: 131000 }).classification).toBe('retryable');
    expect(explainMetaError({ httpStatus: 429 }).classification).toBe('retryable');
    expect(explainMetaError({ httpStatus: 503 }).classification).toBe('retryable');
  });

  test('recipient errors are neither config nor retryable', () => {
    expect(explainMetaError({ httpStatus: 400, code: 131026 })).toMatchObject({
      classification: 'recipient', retryable: false
    });
    expect(explainMetaError({ httpStatus: 400, code: 131047 }).summary).toContain('24-hour');
    expect(explainMetaError({ httpStatus: 400, code: 131021 }).classification).toBe('recipient');
  });

  test('unknown codes fall back honestly with code and trace quoted', () => {
    const unknown = explainMetaError({ httpStatus: 400, code: 999999, fbtraceId: 'trace-9' });
    expect(unknown.classification).toBe('meta_side');
    expect(unknown.retryable).toBe(false);
    expect(unknown.summary).toContain('999999');
    expect(unknown.summary).toContain('trace-9');
    expect(explainMetaError({ httpStatus: 403 }).classification).toBe('fix_config');
    expect(explainMetaError({ httpStatus: 0 }).classification).toBe('retryable');
  });

  test('HTTP failure helper parses bounded bodies and survives malformed ones', () => {
    const body = JSON.stringify({ error: { code: 190, error_subcode: 463, fbtrace_id: 't-7', message: 'secret-ish' } });
    const explained = explainMetaHttpFailure(400, body);
    expect(explained).toMatchObject({ code: 190, subcode: 463, fbtraceId: 't-7', classification: 'fix_config' });
    expect(JSON.stringify(explained)).not.toContain('secret-ish');
    expect(explainMetaHttpFailure(502, '{not json')).toMatchObject({ httpStatus: 502, classification: 'retryable' });
    expect(explainMetaHttpFailure(400, 'x'.repeat(200_000))).toMatchObject({ httpStatus: 400 });
  });
});

describe('Meta phone health parsing (#413)', () => {
  test('quality rating parses GREEN/YELLOW/RED and unknowns stay UNKNOWN', () => {
    expect(parseQualityRating('GREEN')).toBe('GREEN');
    expect(parseQualityRating('yellow')).toBe('YELLOW');
    expect(parseQualityRating(' RED ')).toBe('RED');
    expect(parseQualityRating('PURPLE')).toBe('UNKNOWN');
    expect(parseQualityRating(undefined)).toBe('UNKNOWN');
    expect(parseQualityRating(7)).toBe('UNKNOWN');
  });

  test('messaging tier parses TIER_* and UNLIMITED, garbage is null', () => {
    expect(parseMessagingLimit('TIER_250')).toEqual({ kind: 'tier', perDay: 250 });
    expect(parseMessagingLimit('TIER_1K')).toEqual({ kind: 'tier', perDay: 1000 });
    expect(parseMessagingLimit('tier_10k')).toEqual({ kind: 'tier', perDay: 10_000 });
    expect(parseMessagingLimit('TIER_100K')).toEqual({ kind: 'tier', perDay: 100_000 });
    expect(parseMessagingLimit('UNLIMITED')).toEqual({ kind: 'unlimited' });
    expect(parseMessagingLimit('TIER_')).toBeNull();
    expect(parseMessagingLimit('lots')).toBeNull();
    expect(parseMessagingLimit('')).toBeNull();
    expect(parseMessagingLimit(undefined)).toBeNull();
    expect(parseMessagingLimit('TIER_0')).toBeNull();
  });

  test('phone health combines quality, tier and display number from Graph bodies', () => {
    const health = parsePhoneHealth(
      { quality_rating: 'GREEN', display_phone_number: '+20 111 222 3333' },
      { whatsapp_business_manager_messaging_limit: 'TIER_1K' }
    );
    expect(health).toEqual({
      qualityRating: 'GREEN',
      messagingLimit: { kind: 'tier', perDay: 1000 },
      displayPhoneNumber: '+20 111 222 3333'
    });
    expect(parsePhoneHealth(null)).toEqual({ qualityRating: 'UNKNOWN', messagingLimit: null });
    expect(parsePhoneHealth({ quality_rating: 'RED' })).toEqual({
      qualityRating: 'RED', messagingLimit: null
    });
  });

  test('tier formatting is operator-readable', () => {
    expect(formatMessagingLimit({ kind: 'tier', perDay: 1000 })).toBe('1,000/day');
    expect(formatMessagingLimit({ kind: 'tier', perDay: 250 })).toBe('250/day');
    expect(formatMessagingLimit({ kind: 'unlimited' })).toBe('unlimited');
    expect(formatMessagingLimit(null)).toBe('unknown tier');
  });
});
