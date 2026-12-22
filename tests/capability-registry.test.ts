import { describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { Hono } from 'hono';
import { createCapabilities, registerCapabilityRoutes } from '../src/agent/capabilities-api';
import { CAPABILITY_DECLARATIONS, createCapabilityResolver, resolveCapability, validateCapabilityRegistry } from '../src/agent/capability-contract';
import { capabilityMatrix, resolveRuntimeProfile } from '../src/runtime-profile';
import { testDataDir } from './helpers/test-data-dir';

// #204 slice 1: one capability namespace, aliases resolved at lookup,
// duplicates rejected by a validation function, at module load and here.

describe('#204 capability registry validation', () => {
  test('the shipped registry is unambiguous', () => {
    expect(validateCapabilityRegistry(CAPABILITY_DECLARATIONS)).toEqual([]);
  });

  test('duplicate ids, alias collisions and bad names are all reported', () => {
    const errors = validateCapabilityRegistry([
      { id: 'sales', version: 1, aliases: ['selling'] },
      { id: 'sales', version: 1 },
      { id: 'planner', version: 1, aliases: ['selling', 'sales'] },
      { id: 'Bad Name', version: 0 },
    ]);
    expect(errors).toEqual([
      'duplicate capability name "sales" (id of sales, already used by sales)',
      'invalid version on Bad Name',
      'invalid id "Bad Name" on Bad Name',
      'duplicate capability name "selling" (alias of planner, already used by sales)',
      'duplicate capability name "sales" (alias of planner, already used by sales)',
    ]);
  });

  test('ids resolve to their declaration, case and whitespace insensitive; unknown names do not', () => {
    expect(resolveCapability(' Web_Scout ')?.id).toBe('web_scout');
    expect(resolveCapability('nope')).toBeUndefined();
  });

  test('aliases resolve to the canonical declaration; an ambiguous registry refuses to build', () => {
    const resolve = createCapabilityResolver([{ id: 'voice_synthesis', version: 1, aliases: ['tts'] }]);
    expect(resolve('TTS')?.id).toBe('voice_synthesis');
    expect(() => createCapabilityResolver([{ id: 'a', version: 1, aliases: ['b'] }, { id: 'b', version: 1 }])).toThrow('duplicate capability name "b"');
  });

  test('runtime/transport rows share the namespace without colliding with agent capabilities', () => {
    const agentNames = new Set<string>();
    for (const declaration of CAPABILITY_DECLARATIONS) {
      agentNames.add(declaration.id);
      for (const alias of declaration.aliases ?? []) agentNames.add(alias);
    }
    for (const profileName of ['FULL', 'CORE_MINIMAL'] as const) {
      for (const transport of ['baileys', 'meta-cloud'] as const) {
        const ids = capabilityMatrix(resolveRuntimeProfile(profileName), transport).map((row) => row.capability);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids.filter((id) => agentNames.has(id))).toEqual([]);
        expect(validateCapabilityRegistry(ids.map((id) => ({ id, version: 1 })))).toEqual([]);
      }
    }
  });
});

describe('#204 capability lookup over the API', () => {
  test('?capability= answers one canonical entry or 404', async () => {
    const dir = testDataDir('capability-registry');
    const capabilities = createCapabilities(dir);
    try {
      const server = new Hono();
      const token = ['test', 'owner', 'token'].join('-');
      registerCapabilityRoutes(server, capabilities, token);
      const get = (query: string) => server.request(`/api/agent/capabilities${query}`, { headers: { 'x-agent-owner-token': token } });
      const one = await get('?capability=KNOWLEDGE');
      expect(one.status).toBe(200);
      const body: { capabilities: Array<{ id: string }>; resolvedFrom?: string } = await one.json();
      expect(body.capabilities.map((entry) => entry.id)).toEqual(['knowledge']);
      expect(body.resolvedFrom).toBeUndefined();
      expect((await get('?capability=teleport')).status).toBe(404);
    } finally {
      capabilities.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
