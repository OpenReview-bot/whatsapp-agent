import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { captureMcpContractInventory, serializeMcpContractInventory } from '../scripts/mcp-contract-inventory';

describe('G08 MCP contract inventory', () => {
  it('reconciles every advertised tool against its source definition and the recorded contract', async () => {
    const inventory = await captureMcpContractInventory();
    const names = inventory.contracts.map(contract => contract.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBe(245);
    expect(inventory.gaps.sourceDefinitionsNotAdvertised).toEqual([]);
    expect(inventory.gaps.advertisedWithoutSource).toEqual([]);
    for (const mode of inventory.modes) {
      expect(mode.count).toBe(mode.names.length);
      expect(mode.toolListJsonBytes).toBeGreaterThan(0);
    }
    expect(inventory.contracts.filter(contract => contract.source === null)).toEqual([]);
    expect(inventory.modes.find(mode => mode.id === 'standalone-managed')?.count).toBe(244);
    expect(inventory.modes.find(mode => mode.id === 'standalone-none')?.count).toBe(113);
    expect(inventory.modes.find(mode => mode.id === 'full-baileys')?.count).toBe(245);
    expect(inventory.modes.find(mode => mode.id === 'full-meta-cloud')?.count).toBe(245);
    expect(inventory.modes.find(mode => mode.id === 'core-minimal-baileys')?.count).toBe(244);
    expect(inventory.modes.find(mode => mode.id === 'core-minimal-meta-cloud')?.count).toBe(244);
    expect(inventory.modes.find(mode => mode.id === 'g04-scoped-reader')?.names).toEqual([
      'whatsapp_download_media', 'whatsapp_get_chat_history_coverage', 'whatsapp_get_message_context', 'whatsapp_get_messages', 'whatsapp_get_status', 'whatsapp_list_chats', 'whatsapp_search_chat_memory', 'whatsapp_search_messages',
    ]);
    expect(inventory.gaps.missingDeclaredOutputSchemas.length).toBeGreaterThan(0);
    expect(inventory.gaps.unclassifiedEffectSemantics.length).toBeGreaterThan(0);
    expect(inventory.gaps.advertisedWithoutReferencedOptionalService.length).toBeGreaterThan(0);
    const expected = readFileSync(new URL('../docs/architecture/mcp-contract-inventory.json', import.meta.url), 'utf8');
    expect(serializeMcpContractInventory(inventory)).toBe(expected);
  });
});
