import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  ambiguousAcceptanceExplanation,
  diffPhoneHealth,
  explainMetaError,
  explainMetaHttpFailure,
  explainMetaStatusErrors,
  formatMessagingLimit,
  metaNextActionText,
  metaRetryDecision,
  parseMessagingLimit,
  parseMetaErrorEnvelope,
  parsePhoneHealth,
  parseQualityRating,
  type MetaPhoneHealth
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
      messagingLimitState: 'reported',
      displayPhoneNumber: '+20 111 222 3333'
    });
    expect(parsePhoneHealth(null)).toEqual({ qualityRating: 'UNKNOWN', messagingLimit: null, messagingLimitState: 'not_reported' });
    expect(parsePhoneHealth({ quality_rating: 'RED' })).toEqual({
      qualityRating: 'RED', messagingLimit: null, messagingLimitState: 'not_reported'
    });
  });

  test('tier formatting is operator-readable', () => {
    expect(formatMessagingLimit({ kind: 'tier', perDay: 1000 })).toBe('1,000/day');
    expect(formatMessagingLimit({ kind: 'tier', perDay: 250 })).toBe('250/day');
    expect(formatMessagingLimit({ kind: 'unlimited' })).toBe('unlimited');
    expect(formatMessagingLimit(null)).toBe('unknown tier');
  });
});


const explain = (code: number, httpStatus = 400) => explainMetaError({ httpStatus, code });

describe('Meta next action + acceptance + retry decision (#413 max pass)', () => {

  test('every classification carries a consistent operator next action', () => {
    expect(explain(190).nextAction).toBe('fix_configuration');
    expect(explain(132015).nextAction).toBe('check_template');
    expect(explain(131026).nextAction).toBe('fix_recipient');
    expect(explain(130429).nextAction).toBe('wait_and_retry');
    expect(explain(999999).nextAction).toBe('contact_meta_support');
    expect(metaNextActionText('fix_configuration')).toContain('configuration');
    expect(metaNextActionText('wait_and_retry')).toContain('retry');
    expect(metaNextActionText('verify_before_resending')).toContain('Verify');
  });

  test('acceptance distinguishes a proven Meta rejection from an ambiguous outcome', () => {
    expect(explain(190).acceptance).toBe('rejected');
    expect(explainMetaHttpFailure(429, 'not json').acceptance).toBe('rejected');
    expect(explainMetaHttpFailure(503, 'not json').acceptance).toBe('ambiguous');
    expect(explainMetaHttpFailure(500, JSON.stringify({ error: { code: 131000 } })).acceptance).toBe('rejected');
    const ambiguous = ambiguousAcceptanceExplanation(0);
    expect(ambiguous.acceptance).toBe('ambiguous');
    expect(ambiguous.retryable).toBe(false);
    expect(ambiguous.nextAction).toBe('verify_before_resending');
    expect(ambiguous.summary).toContain('could not be confirmed');
  });

  test('retry decision: never resend an ambiguous send, fail fast on permanent rejections', () => {
    expect(metaRetryDecision(ambiguousAcceptanceExplanation(0), 'send').action).toBe('hold_uncertain');
    expect(metaRetryDecision(explainMetaHttpFailure(503, ''), 'send').action).toBe('hold_uncertain');
    expect(metaRetryDecision(explain(190), 'send').action).toBe('fail_fast');
    expect(metaRetryDecision(explain(131026), 'send').action).toBe('fail_fast');
    expect(metaRetryDecision(explain(132015), 'send').action).toBe('fail_fast');
    expect(metaRetryDecision(explain(130429), 'send').action).toBe('retry');
    expect(metaRetryDecision(explain(131000, 500), 'send').action).toBe('retry');
    expect(metaRetryDecision(explain(999999), 'send').action).toBe('retry');
    // Pre-send (media upload) failures are proven not sent: permanent errors still fail fast.
    expect(metaRetryDecision(explain(190), 'pre_send').action).toBe('fail_fast');
    expect(metaRetryDecision(explain(131000, 500), 'pre_send').action).toBe('retry');
    expect(metaRetryDecision(explain(190), 'read').action).toBe('fail_fast');
    expect(metaRetryDecision(explain(130429), 'read').action).toBe('retry');
  });

  test('new classification coverage: experiment hold, maintenance, two-step verification', () => {
    expect(explain(130472).classification).toBe('retryable');
    expect(explain(131057).classification).toBe('retryable');
    expect(explain(133005).classification).toBe('fix_config');
    expect(explain(133005).field).toBe('phone_number_id');
    expect(explain(133006).classification).toBe('fix_config');
    expect(explain(131052).classification).toBe('fix_config');
    expect(explain(131052).nextAction).toBe('fix_configuration');
  });

  test('scrubDetails redacts formatted phone numbers and parseMessagingLimit rejects malformed unlimited strings', () => {
    const parsed = parseMetaErrorEnvelope({
      error: {
        code: 131026,
        error_data: { details: 'Failed for +20 100 111 2233 and (555) 123-4567' }
      }
    }, 400);
    expect(parsed.details).not.toContain('100');
    expect(parsed.details).not.toContain('555');
    expect(parsed.details).not.toContain('2233');
    expect(parsed.details).not.toContain('4567');
    expect(parseMessagingLimit('UNLIMITED')).toEqual({ kind: 'unlimited' });
    expect(parseMessagingLimit('TIER_UNLIMITED')).toEqual({ kind: 'unlimited' });
    expect(parseMessagingLimit('NOT_UNLIMITED')).toBeNull();
  });
});

describe('Meta webhook status errors (#413 max pass)', () => {
  test('explains a failed-delivery status error without carrying raw provider text', () => {
    const explanation = explainMetaStatusErrors([{
      code: 131026,
      title: 'Message undeliverable',
      message: 'raw provider text mentioning 201112223333 and SECRETTOKENVALUE',
      error_data: { details: 'Recipient 201112223333 is not reachable, token SECRETTOKENVALUE1234567890abcdef' }
    }]);
    expect(explanation?.code).toBe(131026);
    expect(explanation?.classification).toBe('recipient');
    expect(explanation?.nextAction).toBe('fix_recipient');
    expect(explanation?.acceptance).toBe('not_applicable');
    const serialized = JSON.stringify(explanation);
    expect(serialized).not.toContain('201112223333');
    expect(serialized).not.toContain('SECRETTOKENVALUE');
    expect(serialized).not.toContain('raw provider text');
  });

  test('absent or malformed status errors explain to undefined', () => {
    expect(explainMetaStatusErrors(undefined)).toBeUndefined();
    expect(explainMetaStatusErrors([])).toBeUndefined();
    expect(explainMetaStatusErrors([{ title: 'no code' }])).toBeUndefined();
    expect(explainMetaStatusErrors('nope')).toBeUndefined();
  });
});

const health = (qualityRating: MetaPhoneHealth['qualityRating'], perDay?: number): MetaPhoneHealth => ({
  qualityRating,
  messagingLimit: perDay === undefined ? null : { kind: 'tier', perDay },
  messagingLimitState: perDay === undefined ? 'not_reported' : 'reported'
});

describe('Meta phone health transitions + tier failure semantics (#413 max pass)', () => {

  test('tier lookup failure is explicit, not silently unknown', () => {
    const tierError = explainMetaError({ httpStatus: 403, code: 190, fbtraceId: 'Trace123' });
    const parsed = parsePhoneHealth({ quality_rating: 'GREEN' }, undefined, tierError);
    expect(parsed.messagingLimit).toBeNull();
    expect(parsed.messagingLimitState).toBe('unavailable');
    expect(parsed.messagingLimitUnavailable?.classification).toBe('fix_config');
    expect(parsed.messagingLimitUnavailable?.fbtraceId).toBe('Trace123');
    expect(parsePhoneHealth({ quality_rating: 'GREEN' }).messagingLimitState).toBe('not_reported');
    expect(parsePhoneHealth({ quality_rating: 'GREEN' }, { whatsapp_business_manager_messaging_limit: 'TIER_1K' }).messagingLimitState).toBe('reported');
  });

  test('diff detects degradation, tier drops, outage and recovery', () => {
    expect(diffPhoneHealth(health('GREEN', 1000), health('GREEN', 1000))).toEqual([]);
    const degraded = diffPhoneHealth(health('GREEN', 1000), health('YELLOW', 1000));
    expect(degraded.map((t) => t.kind)).toEqual(['quality_degraded']);
    expect(degraded[0]?.severity).toBe('warn');
    const red = diffPhoneHealth(health('YELLOW', 1000), health('RED', 250));
    expect(red.map((t) => t.kind)).toEqual(['quality_degraded', 'tier_changed']);
    expect(red[0]?.severity).toBe('critical');
    expect(red[1]?.severity).toBe('warn');
    expect(diffPhoneHealth(health('RED', 250), health('GREEN', 1000)).map((t) => t.kind))
      .toEqual(['quality_improved', 'tier_changed']);
    expect(diffPhoneHealth(health('GREEN', 1000), health('UNKNOWN', 1000)).map((t) => t.kind)).toEqual(['quality_unknown']);
    expect(diffPhoneHealth(health('GREEN', 1000), 'unavailable').map((t) => t.kind)).toEqual(['became_unavailable']);
    expect(diffPhoneHealth(undefined, health('GREEN', 1000)).map((t) => t.kind)).toEqual(['recovered']);
    const tierGone = diffPhoneHealth(health('GREEN', 1000), {
      qualityRating: 'GREEN', messagingLimit: null, messagingLimitState: 'unavailable',
      messagingLimitUnavailable: { classification: 'meta_side', summary: 'x', nextAction: 'contact_meta_support' }
    });
    expect(tierGone.map((t) => t.kind)).toEqual(['tier_unavailable']);
  });
});

describe('raw provider passthrough regression (#413 max pass)', () => {
  test('Graph error bodies are read only through the bounded explainer', () => {
    // The transport is split across these modules; the guard reads them as one source.
    const source = ['meta-cloud-api', 'meta-cloud-core', 'meta-cloud-errors', 'meta-cloud-types', 'meta-cloud-webhook']
      .map((name) => readFileSync(new URL(`../src/transport/${name}.ts`, import.meta.url), 'utf8'))
      .join('\n');
    const textReads = source.match(/\.text\(\)/g) ?? [];
    expect(textReads.length).toBe(1);
    expect(source).toContain('explainFailedResponse');
    expect(source).not.toMatch(/bodyText[^)]*\$\{/);
    expect(source).not.toContain('error.message');
  });
});
