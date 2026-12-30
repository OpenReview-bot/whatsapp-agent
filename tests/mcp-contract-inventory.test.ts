import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { captureMcpContractInventory, serializeMcpContractInventory } from '../scripts/mcp-contract-inventory';
import { applyInventoryObservations, type InventoryDocInput } from '../scripts/mcp-inventory-doc';

describe('G08 MCP contract inventory', () => {
  it('reconciles every advertised tool against its source definition and the recorded contract', async () => {
    const inventory = await captureMcpContractInventory();
    const names = inventory.contracts.map(contract => contract.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBe(263);
    expect(inventory.gaps.sourceDefinitionsNotAdvertised).toEqual([]);
    expect(inventory.gaps.advertisedWithoutSource).toEqual([]);
    for (const mode of inventory.modes) {
      expect(mode.count).toBe(mode.names.length);
      expect(mode.toolListJsonBytes).toBeGreaterThan(0);
    }
    expect(inventory.contracts.filter(contract => contract.source === null)).toEqual([]);
    expect(inventory.modes.find(mode => mode.id === 'standalone-managed')?.count).toBe(262);
    expect(inventory.modes.find(mode => mode.id === 'standalone-none')?.count).toBe(126);
    expect(inventory.modes.find(mode => mode.id === 'full-baileys')?.count).toBe(263);
    expect(inventory.modes.find(mode => mode.id === 'full-meta-cloud')?.count).toBe(263);
    expect(inventory.modes.find(mode => mode.id === 'core-minimal-baileys')?.count).toBe(262);
    expect(inventory.modes.find(mode => mode.id === 'core-minimal-meta-cloud')?.count).toBe(262);
    // #1056: the named tool profiles on a standalone runner; full is the standalone-managed listing.
    expect(inventory.toolProfiles.map(profile => [profile.id, profile.count])).toEqual([
      ['full', 262], ['core', 20], ['support', 37], ['sales', 44], ['readonly', 125],
    ]);
    const core = inventory.toolProfiles.find(profile => profile.id === 'core');
    const full = inventory.toolProfiles.find(profile => profile.id === 'full');
    expect((core?.toolListJsonBytes ?? Infinity) * 10).toBeLessThan(full?.toolListJsonBytes ?? 0);
    expect(inventory.modes.find(mode => mode.id === 'g04-scoped-reader')?.names).toEqual([
      'whatsapp_download_media', 'whatsapp_get_chat_history_coverage', 'whatsapp_get_message_context', 'whatsapp_get_messages', 'whatsapp_get_status', 'whatsapp_list_chats', 'whatsapp_search_chat_memory', 'whatsapp_search_messages',
    ]);
    expect(inventory.gaps.missingDeclaredOutputSchemas.length).toBeGreaterThan(0);
    expect(inventory.gaps.unclassifiedEffectSemantics.length).toBeGreaterThan(0);
    expect(inventory.gaps.advertisedWithoutReferencedOptionalService.length).toBeGreaterThan(0);
    const expected = readFileSync(new URL('../docs/architecture/mcp-contract-inventory.json', import.meta.url), 'utf8');
    expect(serializeMcpContractInventory(inventory)).toBe(expected);
  });

  it('#204: the inventory narrative is rendered from the JSON artifact, so its counts cannot drift', () => {
    const artifact: InventoryDocInput = JSON.parse(readFileSync(new URL('../docs/architecture/mcp-contract-inventory.json', import.meta.url), 'utf8'));
    const doc = readFileSync(new URL('../docs/architecture/mcp-contract-inventory.md', import.meta.url), 'utf8');
    expect(applyInventoryObservations(doc, artifact)).toBe(doc);
  });
});
