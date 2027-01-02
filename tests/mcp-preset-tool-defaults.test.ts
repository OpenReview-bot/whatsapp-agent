import { describe, expect, test } from 'bun:test';
import { findConnectorPreset } from '../src/mcp/connector-catalog';
import { parseUpsertInput, withPresetToolDefaults } from '../src/server/external-mcp-parsers';

const partners = {
  name: 'Salla Partners', transport: 'streamable-http', url: 'https://partners.mcp.salla.dev', authMode: 'oauth2', presetId: 'salla-partners',
};

function parsed(body: Record<string, unknown>) {
  const input = parseUpsertInput(body);
  if ('error' in input) throw new Error(input.error);
  return input;
}

describe('API-created connections keep the preset tool policies', () => {
  test('a new salla-partners connection gets every portal tool excluded from customer turns', () => {
    const policies = withPresetToolDefaults(parsed(partners)).toolPolicies ?? {};
    expect(policies).toEqual(findConnectorPreset('salla-partners')?.defaultToolPolicies ?? { missing: {} });
    expect(Object.values(policies).every((policy) => policy.customerLaneScope === 'excluded')).toBe(true);
  });

  test('the defaults are a copy, so editing one connection leaves the catalog alone', () => {
    const policies = withPresetToolDefaults(parsed(partners)).toolPolicies ?? {};
    policies.salla_apps = { risk: 'readOnly' };
    expect(findConnectorPreset('salla-partners')?.defaultToolPolicies?.salla_apps?.risk).toBe('mutating');
  });

  test('an explicit toolPolicies map is kept as sent', () => {
    const input = parsed({ ...partners, toolPolicies: { salla_apps: { requiresHumanApproval: true } } });
    expect(withPresetToolDefaults(input).toolPolicies).toEqual({ salla_apps: { requiresHumanApproval: true } });
  });

  test('an id that updates a saved connection is left alone', () => {
    expect(withPresetToolDefaults(parsed({ ...partners, id: 'mcp_1' })).toolPolicies).toBeUndefined();
  });

  test('a preset with no defaults, or no preset, adds nothing', () => {
    expect(withPresetToolDefaults(parsed({ name: 'x', transport: 'streamable-http', url: 'https://x.example/mcp' })).toolPolicies).toBeUndefined();
    expect(withPresetToolDefaults(parsed({ name: 'x', transport: 'streamable-http', url: 'https://x.example/mcp', presetId: 'custom-http' })).toolPolicies).toBeUndefined();
  });
});
