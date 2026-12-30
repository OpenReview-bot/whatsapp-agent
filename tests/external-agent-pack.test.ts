import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { TOOL_TIERS } from '../src/mcp/tool-tiers';
import { isRecord } from '../src/domain/sqlite-values';

// #1113: the pack an outside agent loads. Its safety claim is pinned to the repo's own contracts
// rather than to prose: the tools it may call are read-tier, the tools it must not call are not,
// and every tool it names exists.
const root = join(import.meta.dir, '..');
const pack = join(root, 'plugins/whatsapp-agent');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
/** Parsed JSON as `unknown`; every read below narrows instead of asserting a shape. */
const json = (path: string): unknown => JSON.parse(read(path));
const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

const inventory = record(json('docs/architecture/mcp-contract-inventory.json'));
const known = new Set(list(inventory.contracts).map((contract) => text(record(contract).name)));

/** The tools listed in one fenced block under an exact heading in the pack README. */
function listedTools(heading: string): string[] {
  const readme = read('plugins/whatsapp-agent/README.md');
  const start = readme.indexOf(`## ${heading}`);
  expect(start).toBeGreaterThan(-1);
  const block = readme.slice(start).match(/```text\n([\s\S]*?)```/);
  expect(block).not.toBeNull();
  return (block?.[1] ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
}

describe('external agent pack (#1113)', () => {
  it('ships a Claude Code marketplace whose entry points at the plugin in this tree', () => {
    const marketplace = record(json('.claude-plugin/marketplace.json'));
    expect(text(marketplace.name)).toBe('whatsapp-agent');
    expect(text(record(marketplace.owner).name).trim().length).toBeGreaterThan(0);
    const plugins = list(marketplace.plugins);
    expect(plugins).toHaveLength(1);
    expect(text(record(plugins[0]).name)).toBe('whatsapp-agent');
    expect(text(record(plugins[0]).source)).toBe('./plugins/whatsapp-agent');
    expect(existsSync(join(root, 'plugins/whatsapp-agent/.claude-plugin/plugin.json'))).toBe(true);
  });

  it('declares the manifest fields the client reads, with relative component paths', () => {
    const manifest = record(json('plugins/whatsapp-agent/.claude-plugin/plugin.json'));
    expect(text(manifest.name)).toBe('whatsapp-agent');
    expect(text(manifest.description).length).toBeGreaterThan(40);
    expect(text(manifest.mcpServers)).toBe('./.mcp.json');
    expect(text(manifest.skills)).toBe('./skills');
  });

  it('starts the server over stdio on the read-only channel, and says so', () => {
    const config = record(json('plugins/whatsapp-agent/.mcp.json'));
    const server = record(record(config.mcpServers)['whatsapp-agent']);
    expect(Object.keys(server).length).toBeGreaterThan(0);
    expect(text(server.command)).toBe('bun');
    expect(list(server.args).map(text).join(' ')).toContain('src/mcp/cli.ts');
    const env = record(server.env);
    expect(text(env.MCP_WHATSAPP_CHANNEL)).toBe('none');
    expect(text(env.WA_RUNTIME_MODE)).toBe('owner');
    expect(existsSync(join(root, 'src/mcp/cli.ts'))).toBe(true);
  });

  it('gives every skill directory a SKILL.md whose frontmatter names it', () => {
    const dirs = readdirSync(join(pack, 'skills'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    expect(dirs.length).toBeGreaterThanOrEqual(3);
    for (const dir of dirs) {
      const skill = read(`plugins/whatsapp-agent/skills/${dir}/SKILL.md`);
      expect(skill.startsWith('---\n')).toBe(true);
      const front = skill.slice(4, skill.indexOf('\n---', 4));
      expect(front).toContain(`name: ${dir}`);
      expect(front).toMatch(/description:\s*>/);
    }
  });

  it('lets the agent call only read-tier tools', () => {
    const allowed = listedTools('Tools this pack may call');
    expect(allowed.length).toBeGreaterThan(5);
    for (const tool of allowed) {
      expect(known.has(tool)).toBe(true);
      expect(TOOL_TIERS[tool]?.tier).toBe('read');
    }
  });

  it('names the tools it must not call, and none of them is read-tier', () => {
    const forbidden = listedTools('Tools this pack must not call');
    expect(forbidden).toContain('whatsapp_send_message');
    expect(forbidden).toContain('whatsapp_approve_draft');
    for (const tool of forbidden) {
      expect(known.has(tool)).toBe(true);
      expect(TOOL_TIERS[tool]?.tier).not.toBe('read');
    }
  });

  it('names no tool anywhere in the pack that the server does not register', () => {
    const files = [
      'plugins/whatsapp-agent/README.md',
      'docs/EXTERNAL_AGENT_PACK.md',
      ...readdirSync(join(pack, 'skills'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `plugins/whatsapp-agent/skills/${entry.name}/SKILL.md`),
    ];
    for (const file of files) {
      for (const match of read(file).matchAll(/whatsapp_[a-z0-9_]+/g)) {
        expect({ file, tool: match[0], known: known.has(match[0]) }).toEqual({ file, tool: match[0], known: true });
      }
    }
  });

  it('is documented where the other docs point', () => {
    expect(read('README.md')).toContain('docs/EXTERNAL_AGENT_PACK.md');
    expect(read('docs/MCP_SYSTEM.md')).toContain('EXTERNAL_AGENT_PACK.md');
    expect(read('docs/EXTERNAL_AGENT_PACK.md')).toContain('plugins/whatsapp-agent/.mcp.json');
  });
});
