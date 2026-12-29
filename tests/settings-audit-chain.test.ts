import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { SettingsAuditStore } from '../src/observability/settings-audit-store';
import { AuditChain } from '../src/security/audit-chain';

describe('settings changes in the audit chain (#930)', () => {
  it('appends each recorded settings change to the chain with its fields redacted', () => {
    const chain = new AuditChain({ dbPath: ':memory:' });
    const store = new SettingsAuditStore(new Database(':memory:'));
    store.mirrorTo(chain);
    store.record({ actor: 'owner', resourceType: 'persona', resourceId: 'default', action: 'update', before: { tone: 'formal', systemPrompt: 'old' }, after: { tone: 'friendly', systemPrompt: 'new' } });
    const [row] = chain.list();
    expect(row).toMatchObject({ kind: 'change', action: 'persona.update', entity: 'persona', entityId: 'default' });
    expect(row?.diff).toEqual({ systemPrompt: { before: '[redacted]', after: '[redacted]' }, tone: { before: 'formal', after: 'friendly' } });
    chain.close();
  });
});
