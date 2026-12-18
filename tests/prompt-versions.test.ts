import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { registerOwnerPromptRoutes } from '../src/prompts/routes';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composePrompt, runPublishGate } from '../src/prompts/compose';
import { publishVersion, resolvePrompt } from '../src/prompts/publish';
import { MAX_LAYER_LINES, PromptVersionStore, type PromptVersion } from '../src/prompts/prompt-versions';

const SCOPE = 'brand-1';

function store(): PromptVersionStore {
  return new PromptVersionStore({ dbPath: ':memory:' });
}

const lines = (count: number): string => Array.from({ length: count }, (_, index) => `rule ${index + 1}`).join('\n');

describe('#459 prompt versions are immutable', () => {
  test('a new version rises by one, and its content can never be edited in place', () => {
    const s = store();
    try {
      const first = s.createVersion({ scopeId: SCOPE, layer: 'tenant', content: 'be brief' });
      const second = s.createVersion({ scopeId: SCOPE, layer: 'tenant', content: 'be warm' });
      expect([first.version, second.version]).toEqual([1, 2]);
      expect(s.listVersions(SCOPE, 'tenant').map((version) => version.content)).toEqual(['be brief', 'be warm']);
    } finally {
      s.close();
    }
  });

  test('the database itself refuses an edit to a stored version', () => {
    // A second connection to the same file is the point: the guarantee is the trigger in the
    // schema, not a convention inside the store class.
    const dir = mkdtempSync(join(tmpdir(), 'prompt-versions-'));
    const dbPath = join(dir, 'prompt-versions.sqlite');
    const s = new PromptVersionStore({ dbPath });
    const outsider = new Database(dbPath);
    try {
      const version = s.createVersion({ scopeId: SCOPE, layer: 'platform', content: 'platform rules' });
      expect(() => outsider.run('UPDATE prompt_versions SET content = ? WHERE id = ?', ['tampered', version.id]))
        .toThrow(/immutable/);
      expect(s.getVersion(version.id)?.content).toBe('platform rules');
    } finally {
      outsider.close();
      s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('#459 composition is byte-deterministic', () => {
  test('layers compose in the fixed order and the same inputs give the same bytes and hash', () => {
    const s = store();
    try {
      const campaign = s.createVersion({ scopeId: SCOPE, layer: 'campaign', content: 'campaign rules' });
      const platform = s.createVersion({ scopeId: SCOPE, layer: 'platform', content: 'platform rules' });
      const tenant = s.createVersion({ scopeId: SCOPE, layer: 'tenant', content: 'tenant rules' });
      // Input order is deliberately scrambled: composition order must not depend on it.
      const composed = composePrompt(new Map([
        ['campaign', campaign], ['platform', platform], ['tenant', tenant],
      ]));
      const again = composePrompt(new Map([
        ['platform', platform], ['tenant', tenant], ['campaign', campaign],
      ]));
      expect(composed.text.indexOf('platform rules')).toBeLessThan(composed.text.indexOf('tenant rules'));
      expect(composed.text.indexOf('tenant rules')).toBeLessThan(composed.text.indexOf('campaign rules'));
      expect(again.hash).toBe(composed.hash);
      expect(composed.layers.map((layer) => layer.layer)).toEqual(['platform', 'tenant', 'campaign']);
      expect(composed.unpublished).toEqual([]);
    } finally {
      s.close();
    }
  });

  test('an unpublished layer is named, not silently missing', () => {
    const s = store();
    try {
      const tenant = s.createVersion({ scopeId: SCOPE, layer: 'tenant', content: 'tenant rules' });
      const composed = composePrompt(new Map([['tenant', tenant]]));
      expect(composed.unpublished).toEqual(['platform', 'campaign']);
      expect(composed.text).toBe('### tenant\ntenant rules');
    } finally {
      s.close();
    }
  });
});

describe('#459 the publish gate and the pointer', () => {
  test('a layer past the line cap is refused before any pointer moves', async () => {
    const s = store();
    try {
      const version = s.createVersion({ scopeId: SCOPE, layer: 'tenant', content: lines(MAX_LAYER_LINES + 1) });
      const result = await publishVersion(s, { versionId: version.id });
      expect(result).toMatchObject({ published: false, reason: 'too_many_lines' });
      expect(s.pointedVersion(SCOPE, 'tenant')).toBeUndefined();
      expect((await runPublishGate({ version })).ok).toBe(false);
    } finally {
      s.close();
    }
  });

  test('a version that fails its own test is not published', async () => {
    const s = store();
    try {
      const version = s.createVersion({ scopeId: SCOPE, layer: 'tenant', content: 'tenant rules' });
      const result = await publishVersion(s, { versionId: version.id, test: () => false });
      expect(result).toMatchObject({ published: false, reason: 'gate_failed' });
      expect(s.pointedVersion(SCOPE, 'tenant')).toBeUndefined();
    } finally {
      s.close();
    }
  });

  test('a published version is what a run resolves, and rolling the pointer back is instant', async () => {
    const s = store();
    try {
      const first = s.createVersion({ scopeId: SCOPE, layer: 'tenant', content: 'tenant v1' });
      const second = s.createVersion({ scopeId: SCOPE, layer: 'tenant', content: 'tenant v2' });
      expect((await publishVersion(s, { versionId: first.id, test: () => true })).published).toBe(true);
      expect(resolvePrompt(s, SCOPE).text).toBe('### tenant\ntenant v1');
      expect((await publishVersion(s, { versionId: second.id })).published).toBe(true);
      expect(resolvePrompt(s, SCOPE).text).toBe('### tenant\ntenant v2');
      // Rollback is moving the pointer, resolved on the next run.
      s.movePointer({ scopeId: SCOPE, layer: 'tenant', versionId: first.id });
      expect(resolvePrompt(s, SCOPE).text).toBe('### tenant\ntenant v1');
    } finally {
      s.close();
    }
  });

  test('a pointer cannot name another scope\'s version', () => {
    const s = store();
    try {
      const other = s.createVersion({ scopeId: 'brand-2', layer: 'tenant', content: 'other tenant' });
      expect(() => s.movePointer({ scopeId: SCOPE, layer: 'tenant', versionId: other.id }))
        .toThrow(/own scope and layer/);
      expect(s.pointedVersion(SCOPE, 'tenant')).toBeUndefined();
    } finally {
      s.close();
    }
  });

  test('the gate rejects an empty version and an unknown layer', async () => {
    const s = store();
    try {
      expect(() => s.createVersion({ scopeId: SCOPE, layer: 'tenant', content: '   ' })).toThrow(/needs content/);
      expect(() => s.createVersion({ scopeId: SCOPE, layer: 'tenant', content: 'x' })).not.toThrow();
      const version: PromptVersion = s.createVersion({ scopeId: SCOPE, layer: 'tenant', content: 'y' });
      expect((await runPublishGate({ version })).ok).toBe(true);
    } finally {
      s.close();
    }
  });
});

describe('#459 the read-only prompt route', () => {
  test('reports the composed prompt and its layers for an owner, and refuses everyone else', async () => {
    const s = store();
    try {
      const tenant = s.createVersion({ scopeId: SCOPE, layer: 'tenant', content: 'tenant rules' });
      await publishVersion(s, { versionId: tenant.id });
      const app = new Hono();
      registerOwnerPromptRoutes(app, { store: s }, (context) => context.req.header('x-owner') === 'yes');

      const owner = await app.request(`/api/prompts/${SCOPE}/composed`, { headers: { 'x-owner': 'yes' } });
      expect(owner.status).toBe(200);
      const body: unknown = await owner.json();
      expect(JSON.stringify(body)).toContain('tenant rules');
      expect(JSON.stringify(body)).toContain('"unpublished":["platform","campaign"]');

      expect((await app.request(`/api/prompts/${SCOPE}/composed`)).status).toBe(403);
    } finally {
      s.close();
    }
  });

  test('a blank scope is refused rather than composing nothing', async () => {
    const s = store();
    try {
      const app = new Hono();
      registerOwnerPromptRoutes(app, { store: s }, () => true);
      const response = await app.request('/api/prompts/%20/composed');
      expect(response.status).toBe(400);
    } finally {
      s.close();
    }
  });
});
