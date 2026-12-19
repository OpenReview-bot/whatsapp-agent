import { describe, expect, it } from 'bun:test';
import { ToolSafeguardAuditLedger } from '../src/security/tool-safeguard-audit';

describe('ToolSafeguardAuditLedger (contentless audit)', () => {
  it('records metadata & findings without retaining payload fields and filters violations', () => {
    const ledger = new ToolSafeguardAuditLedger();
    ledger.record({
      toolName: 'crm.update_lead',
      actorType: 'agent',
      actorId: 'copilot-1',
      policyVersion: 'v1',
      model: 'safeguard-20b',
      status: 'succeeded',
      violation: false,
      durationMs: 42,
    });
    const flagged = ledger.record({
      toolName: 'sheets.append_row',
      actorType: 'agent',
      actorId: 'copilot-1',
      policyVersion: 'v1',
      model: 'safeguard-20b',
      status: 'succeeded',
      violation: true,
      findings: ['  indirect_instruction  ', ''],
      durationMs: 85,
    });

    expect(flagged.findings).toEqual(['indirect_instruction']);
    expect(Object.keys(flagged)).not.toContain('input');
    expect(Object.keys(flagged)).not.toContain('output');
    expect(ledger.list({ violationsOnly: true })).toHaveLength(1);
    expect(ledger.list()[0]?.id).toBe(flagged.id);
  });
});
