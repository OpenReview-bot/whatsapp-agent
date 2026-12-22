import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import {
  INTEGRATION_MANIFEST_VERSION, MAX_INTEGRATION_SPEC_BYTES, canonicalJson, importIntegrationSpec,
  looksLikeLiteralSecret, type ManifestImportResult
} from '../src/integrations/manifest';

/** #221 slice 1 (AC-26): the manifest importer parses a spec as data and never reaches the network. */

// Credential-shaped fixtures are assembled from parts so the repository holds no secret-looking literal.
const FAKE_API_KEY = ['sk', 'test', 'Z9q8W7e6R5t4Y3u2I1o0PaSdFgHj'].join('-');
const FAKE_HIGH_ENTROPY = ['aB3dE5', 'gH7jK9', 'mN2pQ4', 'rS6tU8', 'vW1xY0'].join('');

const spec = (over: Record<string, unknown> = {}) => ({
  manifestVersion: INTEGRATION_MANIFEST_VERSION,
  id: 'acme-crm',
  name: 'Acme CRM',
  description: 'Looks up and updates Acme contacts.',
  capabilities: ['capability:knowledge'],
  secrets: ['secret:ACME_API_KEY'],
  endpoints: [{ ref: 'endpoint:https://api.acme.example/v1', purpose: 'Contacts API' }],
  tools: [
    { name: 'find_contact', effect: 'read', endpoint: 'endpoint:https://api.acme.example/v1', secret: 'secret:ACME_API_KEY' },
    { name: 'update_contact', effect: 'write', endpoint: 'endpoint:https://api.acme.example/v1', secret: 'secret:ACME_API_KEY' },
  ],
  ...over,
});

const resolveWithAlias = (name: string) => (name === 'kb' || name === 'knowledge' ? { id: 'knowledge' } : undefined);

function errorsOf(result: ManifestImportResult) {
  if (result.ok) throw new Error('Expected the import to fail');
  return result.errors;
}
function draftOf(result: ManifestImportResult) {
  if (!result.ok) throw new Error(`Expected a draft, got ${JSON.stringify(result.errors)}`);
  return result.draft;
}

const restore: Array<() => void> = [];
afterEach(() => { for (const undo of restore.splice(0)) undo(); });

describe('integration manifest import (#221)', () => {
  it('makes no network call of any kind during import', () => {
    const calls: string[] = [];
    const record = (kind: string) => () => { calls.push(kind); throw new Error('network'); };
    const spies = [
      spyOn(globalThis, 'fetch').mockImplementation(record('fetch')),
      spyOn(net.Socket.prototype, 'connect').mockImplementation(record('socket')),
      spyOn(tls, 'connect').mockImplementation(record('tls')),
      spyOn(dns.promises, 'lookup').mockImplementation(record('dns')),
    ];
    restore.push(() => { for (const spy of spies) spy.mockRestore(); });
    const ok = importIntegrationSpec(JSON.stringify(spec()));
    const bad = importIntegrationSpec(spec({ endpoints: [{ ref: 'endpoint:http://10.0.0.1' }] }));
    const privateHost = importIntegrationSpec(spec({ endpoints: [{ ref: 'endpoint:https://db.internal/x' }], tools: [] }));
    expect(ok.ok).toBe(true);
    expect(bad.ok).toBe(false);
    expect(privateHost.ok).toBe(true);
    expect(calls).toEqual([]);
  });

  it('builds a draft with canonical refs, digests and a static risk review', () => {
    const draft = draftOf(importIntegrationSpec(spec()));
    expect(draft.manifest.id).toBe('acme-crm');
    expect(draft.manifest.endpoints[0]?.ref).toBe('endpoint:https://api.acme.example/v1');
    expect(draft.manifestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(draft.blocked).toBe(false);
    expect(draft.risk.map((finding) => finding.code)).toEqual(['egress', 'write_tool']);
  });

  it('digests the same regardless of key order', () => {
    const a = spec();
    const b = Object.fromEntries(Object.entries(spec()).toReversed());
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(draftOf(importIntegrationSpec(a)).manifestDigest).toBe(draftOf(importIntegrationSpec(b)).manifestDigest);
  });

  it('requires a version and refuses one this runtime does not read', () => {
    const { manifestVersion: _omit, ...unversioned } = spec();
    expect(errorsOf(importIntegrationSpec(unversioned))[0]?.code).toBe('version_required');
    expect(errorsOf(importIntegrationSpec(spec({ manifestVersion: 2 })))[0]?.code).toBe('version_mismatch');
    expect(errorsOf(importIntegrationSpec(spec({ manifestVersion: '1' })))[0]?.code).toBe('invalid_version');
  });

  it('rejects unknown fields at every level, with their location', () => {
    const errors = errorsOf(importIntegrationSpec(spec({
      extra: true,
      tools: [{ name: 'find_contact', effect: 'read', retries: 3 }],
    })));
    expect(errors.map((e) => [e.code, e.path])).toEqual([['unknown_field', 'extra'], ['unknown_field', 'tools[0].retries']]);
  });

  it('rejects malformed capability, secret and endpoint refs with their location', () => {
    const errors = errorsOf(importIntegrationSpec(spec({
      capabilities: ['knowledge', 'capability:teleport'],
      secrets: ['secret:lower_case'],
      endpoints: [{ ref: 'endpoint:http://api.acme.example' }, { ref: 'https://api.acme.example' }, { ref: 'endpoint:https://a.example/#frag' }],
      tools: [],
    })));
    expect(errors.map((e) => [e.code, e.path])).toEqual([
      ['malformed_ref', 'capabilities[0]'],
      ['unknown_capability', 'capabilities[1]'],
      ['malformed_ref', 'secrets[0]'],
      ['malformed_ref', 'endpoints[0].ref'],
      ['malformed_ref', 'endpoints[1].ref'],
      ['malformed_ref', 'endpoints[2].ref'],
    ]);
  });

  it('resolves capability aliases to the canonical id', () => {
    const viaAlias = draftOf(importIntegrationSpec(spec({ capabilities: ['capability:kb'] }), { resolveCapability: resolveWithAlias }));
    expect(viaAlias.manifest.capabilities).toEqual(['capability:knowledge']);
    const direct = draftOf(importIntegrationSpec(spec(), { resolveCapability: resolveWithAlias }));
    expect(viaAlias.manifestDigest).toBe(direct.manifestDigest);
  });

  it('rejects tool refs to secrets or endpoints the manifest did not declare', () => {
    const errors = errorsOf(importIntegrationSpec(spec({
      tools: [{ name: 'find_contact', effect: 'read', endpoint: 'endpoint:https://other.example/', secret: 'secret:OTHER_KEY' }],
    })));
    expect(errors.map((e) => [e.code, e.path])).toEqual([['undeclared_ref', 'tools[0].endpoint'], ['undeclared_ref', 'tools[0].secret']]);
  });

  it('rejects literal secrets in structured fields and never echoes the value', () => {
    const result = importIntegrationSpec(spec({
      name: FAKE_API_KEY,
      endpoints: [
        { ref: `endpoint:https://api.acme.example/v1?api_key=${FAKE_HIGH_ENTROPY}` },
        { ref: `endpoint:https://user:${FAKE_HIGH_ENTROPY}@api.acme.example/` },
      ],
      tools: [],
    }));
    const errors = errorsOf(result);
    expect(errors.map((e) => [e.code, e.path])).toEqual([
      ['literal_secret', 'name'],
      ['literal_secret', 'endpoints[0].ref'],
      ['literal_secret', 'endpoints[1].ref'],
    ]);
    const text = JSON.stringify(result);
    expect(text).not.toContain(FAKE_API_KEY);
    expect(text).not.toContain(FAKE_HIGH_ENTROPY);
  });

  it('redacts secrets in free text and flags every redaction in the risk review', () => {
    const draft = draftOf(importIntegrationSpec(spec({
      description: `Use token: ${FAKE_HIGH_ENTROPY} for testing.`,
      endpoints: [{ ref: 'endpoint:https://api.acme.example/v1', purpose: `Key ${FAKE_API_KEY}` }],
    })));
    expect(JSON.stringify(draft.manifest)).not.toContain(FAKE_HIGH_ENTROPY);
    expect(JSON.stringify(draft.manifest)).not.toContain(FAKE_API_KEY);
    expect(draft.risk.filter((f) => f.code === 'free_text_redacted').map((f) => f.path)).toEqual(['description', 'endpoints[0].purpose']);
  });

  it('marks private endpoints blocking and names destructive tools, unused secrets and broad asks', () => {
    const draft = draftOf(importIntegrationSpec(spec({
      capabilities: ['capability:sales', 'capability:planner', 'capability:operator', 'capability:web_scout', 'capability:documents', 'capability:knowledge'],
      secrets: ['secret:ACME_API_KEY', 'secret:SPARE_KEY'],
      endpoints: [{ ref: 'endpoint:https://127.0.0.1/admin' }],
      tools: [{ name: 'wipe_contacts', effect: 'destructive', endpoint: 'endpoint:https://127.0.0.1/admin', secret: 'secret:ACME_API_KEY' }],
    })));
    expect(draft.blocked).toBe(true);
    const codes = draft.risk.map((f) => `${f.severity}:${f.code}`);
    expect(codes).toContain('blocking:private_endpoint');
    expect(codes).toContain('warning:destructive_tool');
    expect(codes).toContain('info:unused_secret');
    expect(codes).toContain('warning:broad_capabilities');
  });

  it('bounds the input before parsing and rejects junk shapes', () => {
    expect(errorsOf(importIntegrationSpec('x'.repeat(MAX_INTEGRATION_SPEC_BYTES + 1)))[0]?.code).toBe('too_large');
    expect(errorsOf(importIntegrationSpec('{not json'))[0]?.code).toBe('invalid_json');
    expect(errorsOf(importIntegrationSpec('[]'))[0]?.code).toBe('not_object');
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 12; i++) deep = { nested: deep };
    expect(errorsOf(importIntegrationSpec({ ...spec(), deep }))[0]?.code).toBe('too_deep');
    expect(errorsOf(importIntegrationSpec(spec({ tools: [{ name: 'find_contact', effect: 'read' }, { name: 'find_contact', effect: 'read' }] })))[0]?.code).toBe('duplicate');
  });

  it('tells ordinary values from credentials', () => {
    expect(looksLikeLiteralSecret('Acme CRM')).toBe(false);
    expect(looksLikeLiteralSecret('find_contact')).toBe(false);
    expect(looksLikeLiteralSecret('https://api.acme.example/v1/contacts')).toBe(false);
    expect(looksLikeLiteralSecret(FAKE_API_KEY)).toBe(true);
    expect(looksLikeLiteralSecret(FAKE_HIGH_ENTROPY)).toBe(true);
  });
});
