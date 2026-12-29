import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditCommand } from '../src/security/audit-chain-command';
import { AuditChain } from '../src/security/audit-chain';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('audit verify command (#930)', () => {
  it('reports the chain length, and the first broken row with a failing exit code', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'audit-cli-'));
    dirs.push(dataDir);
    const dbPath = join(dataDir, 'audit-chain.sqlite');
    const chain = new AuditChain({ dbPath });
    for (const id of ['a', 'b', 'c']) chain.recordChange({ actor: 'owner', action: 'settings.update', entity: 'settings', entityId: id }, { v: 1 }, { v: 2 });
    chain.close();
    const lines: string[] = [];
    expect(auditCommand(['verify'], dataDir, (line) => lines.push(line))).toBe(0);
    const raw = new Database(dbPath);
    raw.run('DROP TRIGGER audit_chain_no_update');
    raw.run("UPDATE audit_chain SET action='settings.read' WHERE seq=2");
    raw.close();
    expect(auditCommand(['verify'], dataDir, (line) => lines.push(line))).toBe(1);
    expect(lines).toEqual(['audit chain ok: 3 rows', 'audit chain broken at row 2 (hash_mismatch); 1 rows verified before it']);
    expect(auditCommand([], dataDir, (line) => lines.push(line))).toBe(2);
  });
});
