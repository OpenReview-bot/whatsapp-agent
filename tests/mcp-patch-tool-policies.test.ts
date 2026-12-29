import { describe, expect, test } from 'bun:test';
import { mergePatchInput } from '../src/server/external-mcp-parsers';
import type { StoredMcpConnection } from '../src/mcp/mcp-connection-store';

const existing: StoredMcpConnection = {
  id: 'mcp_1', name: 'docs', transport: 'streamable-http', enabled: true, url: 'https://mcp.example.com/mcp',
  authMode: 'none', approvalPolicy: 'write_only', defaultRisk: 'mutating',
  toolPolicies: { create_page: { requiresHumanApproval: true } },
  hasSecrets: false, secretKeys: [], secrets: {}, createdAt: 1, updatedAt: 1,
};

describe('PATCH carries toolPolicies', () => {
  test('a valid map is returned for the store to save', () => {
    const merged = mergePatchInput(existing, { toolPolicies: { create_page: { requiresHumanApproval: false } } });
    expect('error' in merged ? merged : merged.toolPolicies).toEqual({ create_page: { requiresHumanApproval: false } });
  });

  test('an omitted field leaves the stored map alone', () => {
    const merged = mergePatchInput(existing, { timeoutMs: 5_000 });
    expect('error' in merged ? 'error' : merged.toolPolicies).toBeUndefined();
  });

  test('a malformed map or entry is refused', () => {
    expect(mergePatchInput(existing, { toolPolicies: 'all' })).toEqual({ error: 'toolPolicies must be an object of per-tool policies' });
    expect(mergePatchInput(existing, { toolPolicies: { create_page: { risk: 'yolo' } } })).toEqual({ error: "Invalid toolPolicies entry for 'create_page'" });
  });
});
