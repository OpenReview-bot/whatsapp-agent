import { describe, expect, test } from 'bun:test';
import { localOwnerAddress, pairRefusal, probeOwner } from '../src/observability/owner-probe';
import { runDoctor, type DoctorProbes } from '../src/doctor';

// #201 slice 1: doctor and pair ask the running agent instead of opening the session.

const readyz = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
const answer = (state: string, ready: boolean, mode = 'baileys') =>
  ({ status: ready ? 'ready' : 'unready', checks: { transport: { mode, state, ready } }, failures: [] });
const refused = async (): Promise<Response> => { throw new Error('ECONNREFUSED'); };
const notJson = async () => new Response('<html></html>', { status: 200 });
const base = (ownerProbe: DoctorProbes['ownerProbe']): DoctorProbes => ({
  bunVersion: '1.4.5', env: { WHATSAPP_TRANSPORT: 'baileys' }, openStorage: () => 0, uiBuilt: () => true,
  gcloudAuthenticated: async () => true, sessionPaired: () => true, ...(ownerProbe ? { ownerProbe } : {}),
});
const check = async (probe: DoctorProbes['ownerProbe']) =>
  (await runDoctor(base(probe))).checks.find((c) => c.id === 'agent-process');

describe('localOwnerAddress', () => {
  test('probes loopback for a wildcard or missing host and keeps an explicit one', () => {
    expect(localOwnerAddress({})).toBe('127.0.0.1:3000');
    expect(localOwnerAddress({ HOST: '0.0.0.0', PORT: '8080' })).toBe('127.0.0.1:8080');
    expect(localOwnerAddress({ HOST: '::' })).toBe('127.0.0.1:3000');
    expect(localOwnerAddress({ HOST: '10.0.0.5', PORT: '4000' })).toBe('10.0.0.5:4000');
    expect(localOwnerAddress({ HOST: '::1' })).toBe('[::1]:3000');
    expect(localOwnerAddress({ PORT: 'nope' })).toBe('127.0.0.1:3000');
  });
});

describe('probeOwner', () => {
  test('reads the live transport state from a ready or unready answer', async () => {
    expect(await probeOwner({ env: {}, fetchImpl: readyz(200, answer('connected', true)) }))
      .toEqual({ reachable: true, address: '127.0.0.1:3000', ready: true, transportMode: 'baileys', transportState: 'connected' });
    expect(await probeOwner({ env: {}, fetchImpl: readyz(503, answer('connecting', false)) }))
      .toMatchObject({ reachable: true, ready: false, transportState: 'connecting' });
  });

  test('treats a refused connection or a foreign service as not reachable', async () => {
    expect(await probeOwner({ env: {}, fetchImpl: refused })).toEqual({ reachable: false, address: '127.0.0.1:3000' });
    expect(await probeOwner({ env: {}, fetchImpl: readyz(200, { ok: true }) })).toMatchObject({ reachable: false });
    expect(await probeOwner({ env: {}, fetchImpl: notJson })).toMatchObject({ reachable: false });
  });

  test('asks only the readiness endpoint, without following redirects', async () => {
    const seen: Array<{ url: string; redirect?: RequestRedirect }> = [];
    await probeOwner({ env: { PORT: '3100' }, fetchImpl: async (url, init) => {
      seen.push({ url, redirect: init.redirect });
      return new Response(JSON.stringify(answer('connected', true)));
    } });
    expect(seen).toEqual([{ url: 'http://127.0.0.1:3100/readyz', redirect: 'error' }]);
  });
});

describe('pairRefusal', () => {
  test('lets standalone pairing run only when no agent answers', () => {
    expect(pairRefusal({ reachable: false, address: '127.0.0.1:3000' })).toBeUndefined();
    expect(pairRefusal({ reachable: true, address: '127.0.0.1:3000', ready: false, transportMode: 'baileys', transportState: 'qr_ready' }))
      .toContain('owns the WhatsApp session (state: qr_ready)');
    expect(pairRefusal({ reachable: true, address: '127.0.0.1:3000', ready: true, transportMode: 'meta-cloud', transportState: 'connected' }))
      .toContain('needs no device pairing');
  });
});

describe('doctor agent-process check', () => {

  test('passes when the agent answers ready', async () => {
    expect(await check(async () => ({ reachable: true, address: '127.0.0.1:3000', ready: true, transportMode: 'baileys', transportState: 'connected' })))
      .toMatchObject({ level: 'pass', label: 'Agent is running at 127.0.0.1:3000; baileys channel ready (connected)' });
  });

  test('warns when the agent runs with a channel that is not ready', async () => {
    expect(await check(async () => ({ reachable: true, address: '127.0.0.1:3000', ready: false, transportMode: 'baileys', transportState: 'reconnecting' })))
      .toMatchObject({ level: 'warn', label: expect.stringContaining('not ready (reconnecting)') });
  });

  test('warns, without failing, when no agent is running', async () => {
    const result = await check(async () => ({ reachable: false, address: '127.0.0.1:3000' }));
    expect(result).toMatchObject({ level: 'warn', label: 'Agent is not running at 127.0.0.1:3000' });
  });

  test('adds nothing when the probe is not wired, or in preflight', async () => {
    expect(await check(undefined)).toBeUndefined();
    const preflight = await runDoctor(base(async () => ({ reachable: false, address: 'x' })), { preflightOnly: true });
    expect(preflight.checks.find((c) => c.id === 'agent-process')).toBeUndefined();
  });
});
