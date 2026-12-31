import { describe, expect, it } from 'bun:test';
import { formatDoctorReport, runDoctor, type DoctorProbes } from '../src/doctor';
import { MetaCloudTransportError } from '../src/transport/meta-cloud-api';
import { explainMetaError } from '../src/transport/meta-error';

const base = (over: Partial<DoctorProbes> = {}): DoctorProbes => ({
  bunVersion: '1.4.5',
  env: { GEMINI_API_KEY: 'k' },
  openStorage: () => 2,
  uiBuilt: () => true,
  gcloudAuthenticated: async () => false,
  sessionPaired: () => true,
  ...over
});

describe('doctor', () => {
  it('passes with model key, paired session and storage', async () => {
    const r = await runDoctor(base());
    expect(r.exitCode).toBe(0);
    expect(r.liveReady).toBe(true);
    expect(formatDoctorReport(r)).toContain('Ready to start');
  });

  it('fails with exit 1 and never prints a ready message when model auth is missing', async () => {
    const r = await runDoctor(base({ env: {} }));
    expect(r.exitCode).toBe(1);
    expect(r.liveReady).toBe(false);
    const out = formatDoctorReport(r);
    expect(out).toContain('NOT READY');
    expect(out).not.toContain('System ready');
    expect(out).not.toContain('Ready to start');
  });

  it('reports calendar binding health: revoked fails, missing warns, ok passes (#461)', async () => {
    const revoked = await runDoctor(base({
      checkCalendarBindings: async () => [{
        providerId: 'p1', kind: 'google', mode: 'oauth_refresh', state: 'revoked',
        detail: 'Refresh grant revoked or expired; re-authorize the calendar binding',
      }],
    }));
    expect(revoked.checks.find((c) => c.id === 'calendar-p1')?.level).toBe('fail');
    expect(revoked.exitCode).toBe(1);
    const missing = await runDoctor(base({
      checkCalendarBindings: async () => [{
        providerId: 'p1', kind: 'microsoft', mode: 'static', state: 'missing',
        detail: 'Static token env var is empty or unset',
      }],
    }));
    expect(missing.checks.find((c) => c.id === 'calendar-p1')?.level).toBe('warn');
    const ok = await runDoctor(base({
      checkCalendarBindings: async () => [{
        providerId: 'p1', kind: 'google', mode: 'oauth_refresh', state: 'ok',
        detail: 'Refresh exchange healthy',
      }],
    }));
    expect(ok.checks.find((c) => c.id === 'calendar-p1')?.level).toBe('pass');
    expect(ok.exitCode).toBe(0);
  });

  it('reports consented-roster partitions per owner without claiming live consent (#258 slice 12)', async () => {
    const r = await runDoctor(base({
      consentedRosterOwners: () => [
        { ownerId: 'aaaaaaaa-0000-4000-8000-000000000001', projects: 2, enrolledMembers: 3, auditRows: 7 },
        { ownerId: 'bbbbbbbb-0000-4000-8000-000000000002', projects: 1, enrolledMembers: 0, auditRows: 1 },
      ],
    }));
    const check = r.checks.find((c) => c.id === 'consented-roster');
    expect(check?.level).toBe('pass');
    expect(check?.label).toContain('2 owner(s)');
    expect(check?.detail).toContain('3 enrolled member(s)');
    expect(check?.detail).toContain('verified at draft time');
    const unavailable = await runDoctor(base({ consentedRosterOwners: () => undefined }));
    expect(unavailable.checks.find((c) => c.id === 'consented-roster')?.level).toBe('warn');
    const absent = await runDoctor(base());
    expect(absent.checks.find((c) => c.id === 'consented-roster')).toBeUndefined();
  });

  it('accepts gcloud ADC when no key is set', async () => {
    const r = await runDoctor(base({ env: {}, gcloudAuthenticated: async () => true }));
    expect(r.exitCode).toBe(0);
  });

  it('treats a throwing gcloud probe as unauthenticated', async () => {
    const r = await runDoctor(base({ env: {}, gcloudAuthenticated: async () => { throw new Error('no gcloud'); } }));
    expect(r.exitCode).toBe(1);
  });

  it('fails when storage cannot open or Bun is too old', async () => {
    const a = await runDoctor(base({ openStorage: () => { throw new Error('locked'); } }));
    expect(a.checks.find((c) => c.id === 'storage')?.level).toBe('fail');
    expect(a.preflightOk).toBe(false);
    expect(a.exitCode).toBe(1);
    const b = await runDoctor(base({ bunVersion: '1.2.9' }));
    expect(b.exitCode).toBe(1);
    // #400: Baileys 7.3 needs Bun 1.4.4 to honour the egress proxy agent.
    expect((await runDoctor(base({ bunVersion: '1.4.3' }))).checks.find((c) => c.id === 'bun')?.level).toBe('fail');
    expect((await runDoctor(base({ bunVersion: '1.4.4' }))).checks.find((c) => c.id === 'bun')?.level).toBe('pass');
    expect((await runDoctor(base({ bunVersion: '1.10.0' }))).checks.find((c) => c.id === 'bun')?.level).toBe('pass');
  });

  it('reports Chatwoot bridge health: disabled passes, dead deliveries warn (#504)', async () => {
    const disabled = await runDoctor(base({
      chatwootHealth: () => ({ enabled: false, configured: false, dead: 0, pending: 0, unmappedAssignments: 0, overdueSnoozes: 0 }),
    }));
    expect(disabled.checks.find((c) => c.id === 'chatwoot-bridge')?.level).toBe('pass');

    const dead = await runDoctor(base({
      chatwootHealth: () => ({ enabled: true, configured: true, dead: 2, pending: 1, unmappedAssignments: 1, overdueSnoozes: 0 }),
    }));
    const check = dead.checks.find((c) => c.id === 'chatwoot-bridge');
    expect(check?.level).toBe('warn');
    expect(check?.label).toContain('2 dead mirror deliveries');
    expect(check?.detail).toContain('map local assignees');

    const paused = await runDoctor(base({
      chatwootHealth: () => ({ enabled: true, configured: true, pausedReason: 'auth_failed', dead: 0, pending: 0, unmappedAssignments: 0, overdueSnoozes: 0 }),
    }));
    expect(paused.checks.find((c) => c.id === 'chatwoot-bridge')?.label).toContain('paused (auth_failed)');
  });

  it('fails when no WhatsApp session is paired (baileys)', async () => {
    const r = await runDoctor(base({ sessionPaired: () => false }));
    expect(r.exitCode).toBe(1);
    expect(r.checks.find((c) => c.id === 'transport')?.detail).toContain('cli pair');
  });

  it('meta-cloud lists every missing variable', async () => {
    const r = await runDoctor(base({ env: { GEMINI_API_KEY: 'k', WHATSAPP_TRANSPORT: 'meta-cloud', META_CLOUD_PHONE_NUMBER_ID: 'p' } }));
    expect(r.exitCode).toBe(1);
    const detail = r.checks.find((c) => c.id === 'transport')?.detail ?? '';
    for (const name of ['META_CLOUD_GRAPH_VERSION', 'META_CLOUD_BUSINESS_ACCOUNT_ID', 'META_CLOUD_ACCESS_TOKEN',
      'META_CLOUD_APP_SECRET', 'META_CLOUD_VERIFY_TOKEN', 'AGENT_AUTOPILOT_BRAND_ID']) {
      expect(detail).toContain(name);
    }
    expect(detail).not.toContain('META_CLOUD_PHONE_NUMBER_ID');
  });

  it('meta-cloud needs AGENT_AUTOPILOT_BRAND_ID because startup throws without it', async () => {
    const env = { GEMINI_API_KEY: 'k', WHATSAPP_TRANSPORT: 'meta-cloud', META_CLOUD_GRAPH_VERSION: 'v1', META_CLOUD_PHONE_NUMBER_ID: 'p',
      META_CLOUD_BUSINESS_ACCOUNT_ID: 'b', META_CLOUD_ACCESS_TOKEN: 't', META_CLOUD_APP_SECRET: 's', META_CLOUD_VERIFY_TOKEN: 'v' };
    expect((await runDoctor(base({ env }))).exitCode).toBe(1);
    expect((await runDoctor(base({ env: { ...env, AGENT_AUTOPILOT_BRAND_ID: 'brand' } }))).exitCode).toBe(0);
  });

  it('meta-cloud counts the variables a saved Embedded Signup number fills (#901)', async () => {
    const env = { GEMINI_API_KEY: 'k', WHATSAPP_TRANSPORT: 'meta-cloud', META_CLOUD_APP_SECRET: 's',
      META_CLOUD_VERIFY_TOKEN: 'v', AGENT_AUTOPILOT_BRAND_ID: 'brand' };
    let probed = 0;
    const r = await runDoctor(base({
      env, metaCloudSavedFields: () => ['META_CLOUD_GRAPH_VERSION', 'META_CLOUD_PHONE_NUMBER_ID',
        'META_CLOUD_BUSINESS_ACCOUNT_ID', 'META_CLOUD_ACCESS_TOKEN'],
      metaPhoneHealth: async () => { probed += 1; return { qualityRating: 'GREEN', messagingLimit: { kind: 'unlimited' }, messagingLimitState: 'reported' }; }
    }));
    expect(r.checks.find((c) => c.id === 'transport')).toMatchObject({ level: 'pass' });
    expect(probed).toBe(1);
    expect(r.exitCode).toBe(0);
  });

  it('meta-cloud phone health: GREEN passes with the tier, YELLOW warns, RED fails (#413)', async () => {
    const env = {
      GEMINI_API_KEY: 'k', WHATSAPP_TRANSPORT: 'meta-cloud', META_CLOUD_GRAPH_VERSION: 'v24.0',
      META_CLOUD_PHONE_NUMBER_ID: '12345098765', META_CLOUD_BUSINESS_ACCOUNT_ID: 'waba-1',
      META_CLOUD_ACCESS_TOKEN: 't', META_CLOUD_APP_SECRET: 's', META_CLOUD_VERIFY_TOKEN: 'v',
      AGENT_AUTOPILOT_BRAND_ID: 'brand'
    };
    const green = await runDoctor(base({
      env, metaPhoneHealth: async () => ({ qualityRating: 'GREEN', messagingLimit: { kind: 'tier', perDay: 1000 }, messagingLimitState: 'reported' })
    }));
    expect(green.checks.find((c) => c.id === 'meta-phone-health')).toMatchObject({ level: 'pass' });
    expect(green.checks.find((c) => c.id === 'meta-phone-health')?.label).toContain('1,000/day');
    expect(green.exitCode).toBe(0);

    const yellow = await runDoctor(base({
      env, metaPhoneHealth: async () => ({ qualityRating: 'YELLOW', messagingLimit: { kind: 'unlimited' }, messagingLimitState: 'reported' })
    }));
    expect(yellow.checks.find((c) => c.id === 'meta-phone-health')?.level).toBe('warn');

    const red = await runDoctor(base({
      env, metaPhoneHealth: async () => ({ qualityRating: 'RED', messagingLimit: null, messagingLimitState: 'not_reported' })
    }));
    expect(red.checks.find((c) => c.id === 'meta-phone-health')?.level).toBe('fail');
    expect(red.exitCode).toBe(1);
  });

  it('meta-cloud phone health failure renders the classified explanation (#413)', async () => {
    const env = {
      GEMINI_API_KEY: 'k', WHATSAPP_TRANSPORT: 'meta-cloud', META_CLOUD_GRAPH_VERSION: 'v24.0',
      META_CLOUD_PHONE_NUMBER_ID: '12345098765', META_CLOUD_BUSINESS_ACCOUNT_ID: 'waba-1',
      META_CLOUD_ACCESS_TOKEN: 't', META_CLOUD_APP_SECRET: 's', META_CLOUD_VERIFY_TOKEN: 'v',
      AGENT_AUTOPILOT_BRAND_ID: 'brand'
    };
    const explanation = explainMetaError({ httpStatus: 400, code: 190, subcode: 463, fbtraceId: 'trace-doc' });
    const failure = new MetaCloudTransportError(`Meta phone health lookup failed: ${explanation.summary}`, explanation);
    const r = await runDoctor(base({ env, metaPhoneHealth: async () => { throw failure; } }));
    const check = r.checks.find((c) => c.id === 'meta-phone-health');
    expect(check?.level).toBe('fail');
    expect(check?.detail).toContain('expired');
    expect(check?.detail).toContain('trace-doc');
    expect(r.exitCode).toBe(1);
  });

  it('an empty HOST is loopback, like server startup', async () => {
    const r = await runDoctor(base({ env: { GEMINI_API_KEY: 'k', HOST: '' } }));
    expect(r.checks.find((c) => c.id === 'dashboard-auth')).toBeUndefined();
    expect(r.exitCode).toBe(0);
  });

  it('--strict with only a warning is not ready and never prints a ready message', async () => {
    const r = await runDoctor(base({ uiBuilt: () => false }), { strict: true });
    expect(r.exitCode).toBe(1);
    expect(r.liveReady).toBe(false);
    const out = formatDoctorReport(r);
    expect(out).toContain('NOT READY');
    expect(out).not.toContain('Ready to start');
  });

  it('shows why gcloud failed and strips terminal control characters from environment text', async () => {
    const r = await runDoctor(base({ env: { WHATSAPP_TRANSPORT: 'x\u001b[2Jy\nFAKE OK' }, gcloudAuthenticated: async () => { throw new Error('no project\u001b[31m'); } }));
    const out = formatDoctorReport(r);
    expect(out).toContain('no project');
    expect(out).not.toContain('\u001b');
    expect(r.checks.find((c) => c.id === 'transport')?.label).not.toContain('\n');
  });

  it('reports host-pinning configuration problems (#442)', async () => {
    const strong = ['doctor', 'owner', 'token', 'with', 'adequate', 'entropy'].join('-');
    const proxyNoToken = await runDoctor(base({ env: { GEMINI_API_KEY: 'k', AGENT_TRUSTED_PROXY: 'true' } }));
    expect(proxyNoToken.checks.find((c) => c.id === 'host-pinning')?.level).toBe('fail');
    expect(proxyNoToken.exitCode).toBe(1);

    const proxyNoHost = await runDoctor(base({ env: { GEMINI_API_KEY: 'k', AGENT_TRUSTED_PROXY: 'true', AGENT_DASHBOARD_TOKEN: strong } }));
    expect(proxyNoHost.checks.find((c) => c.id === 'host-pinning')?.level).toBe('warn');

    const exposedNoHost = await runDoctor(base({ env: { GEMINI_API_KEY: 'k', HOST: '0.0.0.0', AGENT_DASHBOARD_TOKEN: strong } }));
    expect(exposedNoHost.checks.find((c) => c.id === 'host-pinning')?.level).toBe('warn');

    const invalid = await runDoctor(base({ env: { GEMINI_API_KEY: 'k', AGENT_ALLOWED_HOSTS: 'not a host!' } }));
    expect(invalid.checks.find((c) => c.id === 'host-pinning')?.level).toBe('fail');

    const configured = await runDoctor(base({ env: { GEMINI_API_KEY: 'k', HOST: '0.0.0.0', AGENT_DASHBOARD_TOKEN: strong, AGENT_ALLOWED_ORIGINS: 'https://wa.example.com' } }));
    expect(configured.checks.find((c) => c.id === 'host-pinning')?.level).toBe('pass');

    const local = await runDoctor(base());
    expect(local.checks.find((c) => c.id === 'host-pinning')?.level).toBe('pass');
  });

  it('rejects an unknown transport and an exposed host without a strong token', async () => {
    const a = await runDoctor(base({ env: { GEMINI_API_KEY: 'k', WHATSAPP_TRANSPORT: 'carrier-pigeon' } }));
    expect(a.exitCode).toBe(1);
    const b = await runDoctor(base({ env: { GEMINI_API_KEY: 'k', HOST: '0.0.0.0', AGENT_DASHBOARD_TOKEN: 'short' } }));
    expect(b.checks.find((c) => c.id === 'dashboard-auth')?.level).toBe('fail');
  });

  it('--preflight skips live checks and does not claim live readiness', async () => {
    const r = await runDoctor(base({ env: {}, sessionPaired: () => false }), { preflightOnly: true });
    expect(r.exitCode).toBe(0);
    expect(r.liveReady).toBe(false);
    expect(formatDoctorReport(r, { preflightOnly: true })).toContain('Live readiness was not checked');
  });

  it('--strict turns warnings into a failing exit code', async () => {
    const r = await runDoctor(base({ uiBuilt: () => false }), { strict: true });
    expect(r.warnings).toBe(1);
    expect(r.exitCode).toBe(1);
    expect((await runDoctor(base({ uiBuilt: () => false }))).exitCode).toBe(0);
  });
});


describe('doctor Meta health failure semantics (#413 max pass)', () => {
  const env = {
    WHATSAPP_TRANSPORT: 'meta-cloud',
    META_CLOUD_GRAPH_VERSION: 'v24.0', META_CLOUD_PHONE_NUMBER_ID: '123456789',
    META_CLOUD_BUSINESS_ACCOUNT_ID: '987654321', META_CLOUD_ACCESS_TOKEN: 'token',
    META_CLOUD_APP_SECRET: 'secret', META_CLOUD_VERIFY_TOKEN: 'verify', AGENT_AUTOPILOT_BRAND_ID: 'brand'
  };

  it('GREEN quality with an unavailable tier lookup warns instead of passing silently', async () => {
    const r = await runDoctor(base({
      env,
      metaPhoneHealth: async () => ({
        qualityRating: 'GREEN', messagingLimit: null, messagingLimitState: 'unavailable',
        messagingLimitUnavailable: { classification: 'fix_config', summary: 'The access token is not allowed to perform this action.', nextAction: 'fix_configuration', fbtraceId: 'Trace9' }
      })
    }));
    const check = r.checks.find((c) => c.id === 'meta-phone-health');
    expect(check?.level).toBe('warn');
    expect(check?.detail).toContain('tier');
    expect(check?.detail).toContain('Trace9');
  });

  it('RED quality detail carries the next action', async () => {
    const r = await runDoctor(base({ env, metaPhoneHealth: async () => ({ qualityRating: 'RED', messagingLimit: { kind: 'tier', perDay: 250 }, messagingLimitState: 'reported' }) }));
    const check = r.checks.find((c) => c.id === 'meta-phone-health');
    expect(check?.level).toBe('fail');
    expect(check?.detail).toContain('Account quality');
  });
});
