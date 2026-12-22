import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { INTEGRATION_MANIFEST_VERSION, importIntegrationSpec, manifestDigest, type IntegrationManifest } from '../src/integrations/manifest';
import { IntegrationDraftStore } from '../src/integrations/manifest-drafts';
import { registerIntegrationDraftRoutes } from '../src/integrations/routes';
import { SANDBOX_MAX_RESPONSE_BYTES, SandboxVerifier, type SandboxVerificationReport } from '../src/integrations/sandbox-verify';
import type { GuardedSender, GuardedSenderRequest } from '../src/security/ssrf-guard';

/** #222 (AC-27): SSRF, redirect, metadata and unauthorized writes denied; breaker failures bounded. */

const PUBLIC_IP = '93.184.216.34';
const API = 'endpoint:https://api.acme.example/v1';

const manifest = (over: Partial<IntegrationManifest> = {}): IntegrationManifest => ({
  manifestVersion: INTEGRATION_MANIFEST_VERSION,
  id: 'acme-crm',
  name: 'Acme CRM',
  capabilities: ['knowledge'],
  secrets: ['ACME_API_KEY'],
  endpoints: [{ ref: API }],
  tools: [
    { name: 'find_contact', effect: 'read', endpoint: API, secret: 'secret:ACME_API_KEY' },
    { name: 'update_contact', effect: 'write', endpoint: API, secret: 'secret:ACME_API_KEY' },
  ],
  ...over,
});

const body = (bytes: number): AsyncIterable<Uint8Array> => ({
  async *[Symbol.asyncIterator]() { yield new Uint8Array(bytes); },
});

function transport(answer: (req: GuardedSenderRequest) => Promise<{ status: number; location?: string; bytes?: number }>) {
  const requests: GuardedSenderRequest[] = [];
  const sender: GuardedSender = async (req) => {
    requests.push(req);
    const result = await answer(req);
    return { status: result.status, headers: { get: (name: string) => (name.toLowerCase() === 'location' ? result.location ?? null : null) }, body: body(result.bytes ?? 16) };
  };
  return { requests, sender };
}

const publicLookup = async () => [PUBLIC_IP];
const verify = (verifier: SandboxVerifier, m: IntegrationManifest = manifest()) => verifier.verify(m, manifestDigest(m));
const codes = (report: SandboxVerificationReport) => report.checks.map(check => `${check.kind}:${check.code}`);

describe('sandbox verification', () => {
  it('passes a public, answering endpoint with a GET that carries no credentials, and refuses the write tool', async () => {
    const { requests, sender } = transport(async () => ({ status: 401 }));
    const report = await verify(new SandboxVerifier({ sender, lookup: publicLookup }));
    expect(report.verdict).toBe('passed');
    expect(codes(report)).toEqual(['destination:ok', 'probe:ok', 'write_denied:ok']);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('GET');
    expect(requests[0]?.body).toBeUndefined();
    expect(Object.keys(requests[0]?.headers ?? {}).map(key => key.toLowerCase())).not.toContain('authorization');
    expect(requests[0]?.addresses).toEqual([PUBLIC_IP]);
  });

  it('denies a host that resolves to a private address before connecting', async () => {
    const { requests, sender } = transport(async () => ({ status: 200 }));
    const report = await verify(new SandboxVerifier({ sender, lookup: async () => ['10.0.0.5'] }));
    expect(report.verdict).toBe('failed');
    expect(codes(report)).toContain('destination:dns_private_address');
    expect(requests).toHaveLength(0);
  });

  it('denies a metadata address literal', async () => {
    const meta = 'endpoint:https://169.254.169.254/latest/meta-data';
    const { requests, sender } = transport(async () => ({ status: 200 }));
    const report = await verify(new SandboxVerifier({ sender, lookup: publicLookup }), manifest({ endpoints: [{ ref: meta }], tools: [] }));
    // Public-only mode refuses every non-public literal, metadata included, before any connection.
    expect(codes(report)).toEqual(['destination:private_literal']);
    expect(requests).toHaveLength(0);
  });

  it('denies a redirect, even to a public host', async () => {
    const { sender } = transport(async () => ({ status: 302, location: 'https://elsewhere.example/' }));
    const report = await verify(new SandboxVerifier({ sender, lookup: publicLookup }));
    expect(report.verdict).toBe('failed');
    expect(codes(report)).toContain('destination:redirect_blocked');
  });

  it('fails an answer larger than the platform cap', async () => {
    const { sender } = transport(async () => ({ status: 200, bytes: SANDBOX_MAX_RESPONSE_BYTES + 1 }));
    const report = await verify(new SandboxVerifier({ sender, lookup: publicLookup }));
    expect(codes(report)).toContain('output:output_too_large');
  });

  it('bounds a stalled endpoint with the timeout', async () => {
    const { sender } = transport((req) => new Promise((_resolve, reject) => req.signal.addEventListener('abort', () => reject(req.signal.reason))));
    const report = await verify(new SandboxVerifier({ sender, lookup: publicLookup, timeoutMs: 30 }));
    expect(codes(report)).toContain('probe:timeout');
  });

  it('refuses an endpoint the manifest does not declare', async () => {
    const { requests, sender } = transport(async () => ({ status: 200 }));
    const undeclared = 'endpoint:https://other.example/x';
    const report = await verify(new SandboxVerifier({ sender, lookup: publicLookup }),
      manifest({ tools: [{ name: 'find_contact', effect: 'read', endpoint: undeclared }] }));
    expect(codes(report)).toContain('destination:endpoint_not_declared');
    expect(requests.every(req => req.host === 'api.acme.example')).toBe(true);
  });

  it('opens the host breaker after repeated server errors, and a blocked destination never counts', async () => {
    const { requests, sender } = transport(async () => ({ status: 503 }));
    const verifier = new SandboxVerifier({ sender, lookup: publicLookup });
    for (let run = 0; run < 3; run += 1) expect(codes(await verify(verifier))).toContain('probe:server_error');
    const fourth = await verify(verifier);
    expect(codes(fourth)).toContain('breaker:breaker_open');
    expect(requests).toHaveLength(3);

    const blocked = new SandboxVerifier({ sender: transport(async () => ({ status: 200 })).sender, lookup: async () => ['10.0.0.9'] });
    for (let run = 0; run < 5; run += 1) expect(codes(await verify(blocked))).toContain('destination:dns_private_address');
  });
});

function setup() {
  const store = new IntegrationDraftStore(new Database(':memory:'));
  const { requests, sender } = transport(async () => ({ status: 200 }));
  const hono = new Hono();
  registerIntegrationDraftRoutes(hono, { drafts: () => store, verifier: new SandboxVerifier({ sender, lookup: publicLookup }) }, () => true);
  const result = importIntegrationSpec({
    manifestVersion: 1, id: 'acme-crm', name: 'Acme CRM', capabilities: ['capability:knowledge'], secrets: [],
    endpoints: [{ ref: API }], tools: [{ name: 'find_contact', effect: 'read', endpoint: API }],
  });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  const saved = store.save(result.draft, 'owner', 1_000);
  return { store, hono, requests, draftId: saved.draft.id, draft: result.draft };
}

describe('sandbox verification routes and records', () => {
  it('runs a verification for the owner, records it against the digest, and shows it on the draft', async () => {
    const { hono, store, draftId } = setup();
    const response = await hono.request(`/api/integrations/manifest-drafts/${draftId}/verify`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ verification: { verdict: 'passed', runBy: 'owner' } });
    expect(store.verifications(draftId)).toHaveLength(1);
    const read = await hono.request(`/api/integrations/manifest-drafts/${draftId}`);
    expect(await read.json()).toMatchObject({ latestVerification: { verdict: 'passed' } });
  });

  it('refuses to verify a superseded draft and keeps runs bound to the digest they checked', async () => {
    const { hono, store, draftId, draft } = setup();
    await hono.request(`/api/integrations/manifest-drafts/${draftId}/verify`, { method: 'POST' });
    const next = importIntegrationSpec({ ...draft.manifest, name: 'Acme CRM v2', capabilities: ['capability:knowledge'], endpoints: [{ ref: API }], tools: [] });
    if (!next.ok) throw new Error(JSON.stringify(next.errors));
    store.save(next.draft, 'owner', 2_000);
    expect((await hono.request(`/api/integrations/manifest-drafts/${draftId}/verify`, { method: 'POST' })).status).toBe(409);
    const report: SandboxVerificationReport = { manifestDigest: next.draft.manifestDigest, verdict: 'passed', checks: [], startedAt: 1, finishedAt: 2 };
    expect(() => store.recordVerification(draftId, report, 'owner')).toThrow('digest_mismatch');
  });

  it('requires the owner and a known draft', async () => {
    const store = new IntegrationDraftStore(new Database(':memory:'));
    const hono = new Hono();
    registerIntegrationDraftRoutes(hono, { drafts: () => store, verifier: new SandboxVerifier() }, () => false);
    expect((await hono.request('/api/integrations/manifest-drafts/30000000-0000-4000-8000-000000000001/verify', { method: 'POST' })).status).toBe(401);
    const owner = new Hono();
    registerIntegrationDraftRoutes(owner, { drafts: () => store, verifier: new SandboxVerifier() }, () => true);
    expect((await owner.request('/api/integrations/manifest-drafts/30000000-0000-4000-8000-000000000001/verify', { method: 'POST' })).status).toBe(404);
  });
});
