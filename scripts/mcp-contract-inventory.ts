import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { readFileSync, readdirSync } from 'node:fs';
import { createWhatsAppMcpServer, type WhatsAppMcpServerDeps } from '../src/mcp/server';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { capabilityMatrix, resolveRuntimeProfile, type RuntimeProfileName, type TransportMode } from '../src/runtime-profile';
import { GeminiProvider } from '../src/ai/providers/gemini-provider';
import { applyInventoryObservations } from './mcp-inventory-doc';
import { mcpToolCategory } from '../src/mcp/tool-categories';
import { MCP_TOOL_PROFILE_NAMES, mcpToolProfileTools } from '../src/mcp/tool-profiles';

type ListedTool = Awaited<ReturnType<Client['listTools']>>['tools'][number];
type SourceInfo = {
  path: string;
  directContextReferences: string[];
  explicitlyRequiredServices: string[];
};

const repositoryRoot = new URL('../', import.meta.url);
const artifact = new URL('docs/architecture/mcp-contract-inventory.json', repositoryRoot);
const inventoryDoc = new URL('docs/architecture/mcp-contract-inventory.md', repositoryRoot);
const readSource = (path: string): string => readFileSync(new URL(path, repositoryRoot), 'utf8');
const sortedUnique = (values: Iterable<string>): string[] => [...new Set(values)].toSorted();
const failOnInvocation = async (): Promise<never> => {
  throw new Error('Contract inventory must not invoke business operations');
};

function sourceInventory(): Map<string, SourceInfo> {
  const result = new Map<string, SourceInfo>();
  const capture = (path: string, pattern: RegExp) => {
    const source = readSource(path);
    const matches = [...source.matchAll(pattern)];
    for (const [index, match] of matches.entries()) {
      const name = match[1];
      if (!name) throw new Error('Missing source tool name');
      if (result.has(name)) throw new Error('Duplicate source tool name: ' + name);
      const body = source.slice(match.index, matches[index + 1]?.index ?? source.length);
      const refs = sortedUnique([...body.matchAll(/\b(?:ctx|deps)\.(\w+)/g)].map(item => item[1] ?? '').filter(Boolean));
      const required = sortedUnique([...body.matchAll(/\brequireService\((?:ctx|deps)\.(\w+)/g)].map(item => item[1] ?? '').filter(Boolean));
      result.set(name, { path, directContextReferences: refs, explicitlyRequiredServices: required });
    }
  };
  // #270: the switch cases live in server.ts and its tool family modules (server-*-tools.ts).
  const caseSources = readdirSync(new URL('src/mcp/', repositoryRoot))
    .filter((entry) => /^server-[a-z]+-tools\.ts$/.test(entry))
    .toSorted()
    .map((entry) => 'src/mcp/' + entry);
  for (const path of ['src/mcp/server.ts', ...caseSources]) capture(path, /^\s*case '(whatsapp_[a-z0-9_]+)':/gm);
  for (const entry of readdirSync(new URL('src/mcp/tools/', repositoryRoot)).toSorted()) {
    if (entry === 'index.ts' || !entry.endsWith('.ts')) continue;
    capture('src/mcp/tools/' + entry, /^\s*name: '(whatsapp_[a-z0-9_]+)',/gm);
  }
  return result;
}

/** #200: the owner reader's tools now live in one place, so the read set is read from there. */
function scopedReaderAllowlist(): ReadonlySet<string> {
  const source = readSource('src/server/runtime-attach.ts');
  const match = /export function runtimeAttachAllowedTools\(write: boolean(?:, pair = false)?\)[\s\S]*?const readOnly = \[([^\]]+)\]/.exec(source);
  if (!match?.[1]) throw new Error('Cannot locate the G04 owner reader allowlist');
  const names = [...match[1].matchAll(/'(whatsapp_[a-z0-9_]+)'/g)].map(item => item[1] ?? '').filter(Boolean);
  if (names.length === 0 || names.length !== new Set(names).size) throw new Error('Invalid G04 reader allowlist');
  return new Set(names);
}

async function listActualTools(deps: WhatsAppMcpServerDeps): Promise<ListedTool[]> {
  const server = createWhatsAppMcpServer(deps);
  const client = new Client({ name: 'contract-inventory', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools: ListedTool[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      tools.push(...page.tools);
      cursor = page.nextCursor;
      if (cursor) {
        if (seenCursors.has(cursor)) throw new Error('Repeated MCP discovery cursor');
        seenCursors.add(cursor);
      }
    } while (cursor);
    if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error('Duplicate advertised tool name');
    return tools;
  } finally {
    await client.close();
    await server.close();
  }
}

interface ModeSpec {
  id: string;
  profile?: RuntimeProfileName;
  transport?: TransportMode;
  readOnly?: boolean;
  allowedTools?: ReadonlySet<string>;
}

interface ObservedMode {
  id: string;
  profile: RuntimeProfileName | null;
  transport: TransportMode | null;
  authorization: 'owner-allowlist-and-read-filter' | 'read-filter' | 'full-list';
  configuredOptionalServices: string[];
  count: number;
  toolListJsonBytes: number;
  names: string[];
}

function modeSpecifications(): ModeSpec[] {
  const modes: ModeSpec[] = [
    { id: 'standalone-managed' },
    { id: 'standalone-none', readOnly: true },
    { id: 'g04-scoped-reader', readOnly: true, allowedTools: scopedReaderAllowlist() },
  ];
  for (const profile of ['FULL', 'CORE_MINIMAL'] as const) {
    for (const transport of ['baileys', 'meta-cloud'] as const) {
      modes.push({ id: profile.toLowerCase().replaceAll('_', '-') + '-' + transport, profile, transport });
    }
  }
  return modes;
}

/** Capture the server's real discovery contract without starting a provider or invoking any tool. */
export async function captureMcpContractInventory() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  const moderatorAgent = new ModeratorAgent(new GeminiProvider({ generateContent: failOnInvocation, setUnifiedModel: () => {}, isConfigured: () => true }), memoryStore);
  const base: WhatsAppMcpServerDeps = {
    memoryStore, moderatorAgent,
    whatsappClient: {
      getState: () => ({ state: 'disconnected', updatedAt: 0 }),
      sendMessage: failOnInvocation,
      sendReaction: failOnInvocation,
    },
  };
  try {
    const sources = sourceInventory();
    const allTools = new Map<string, ListedTool>();
    const modes: ObservedMode[] = [];
    for (const spec of modeSpecifications()) {
      const profile = spec.profile ? resolveRuntimeProfile(spec.profile) : undefined;
      const hasFunnel = profile?.funnelEnabled === true;
      const tools = await listActualTools({
        ...base, readOnly: spec.readOnly, allowedTools: spec.allowedTools,
        runtimeProfile: profile?.name, transportMode: spec.transport,
        capabilityMatrix: profile && spec.transport ? capabilityMatrix(profile, spec.transport) : undefined,
        funnelEngine: hasFunnel ? { dispatch: failOnInvocation } : undefined,
      });
      for (const tool of tools) {
        const known = allTools.get(tool.name);
        if (known && JSON.stringify(known) !== JSON.stringify(tool)) throw new Error('Contract differs by mode: ' + tool.name);
        allTools.set(tool.name, tool);
      }
      modes.push({
        id: spec.id,
        profile: profile?.name ?? null,
        transport: spec.transport ?? null,
        authorization: spec.allowedTools ? 'owner-allowlist-and-read-filter' : spec.readOnly ? 'read-filter' : 'full-list',
        configuredOptionalServices: hasFunnel ? ['funnelEngine'] : [],
        count: tools.length,
        toolListJsonBytes: Buffer.byteLength(JSON.stringify({ tools })),
        names: sortedUnique(tools.map(tool => tool.name)),
      });
    }
    // #1056: what each named tool profile lists on a standalone runner, measured like the modes.
    const toolProfiles = [];
    for (const name of MCP_TOOL_PROFILE_NAMES) {
      const keep = mcpToolProfileTools(name);
      const tools = await listActualTools({ ...base, ...(keep ? { toolProfile: keep } : {}) });
      toolProfiles.push({ id: name, count: tools.length, toolListJsonBytes: Buffer.byteLength(JSON.stringify({ tools })) });
    }
    const readNames = new Set(modes.find(mode => mode.id === 'standalone-none')?.names ?? []);
    const contracts = [...allTools.values()].toSorted((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0).map(tool => ({
      name: tool.name,
      source: sources.get(tool.name) ?? null,
      schema: tool,
      observedModes: modes.filter(mode => mode.names.includes(tool.name)).map(mode => mode.id),
      effectHint: tool.annotations?.destructiveHint === true ? 'declared-destructive'
        : tool.annotations?.openWorldHint === true ? 'declared-external'
          : readNames.has(tool.name) ? 'read-filter-admitted' : 'unclassified',
      resultContract: tool.outputSchema ? 'declared-output-schema' : 'undeclared-tool-specific-output',
      // #204: the capability category the tool names (src/mcp/tool-categories.ts); null is a gap.
      category: mcpToolCategory(tool.name) ?? null,
    }));
    const advertisedWithoutReferencedOptionalService = contracts.flatMap(contract => {
      const required = contract.source?.explicitlyRequiredServices ?? [];
      return modes.filter(mode => mode.names.includes(contract.name))
        .flatMap(mode => {
          const absent = required.filter(service => !mode.configuredOptionalServices.includes(service));
          return absent.length ? [{ tool: contract.name, mode: mode.id, absentServices: absent }] : [];
        });
    });
    return {
      schemaVersion: 1,
      modes,
      toolProfiles,
      contracts,
      gaps: {
        sourceDefinitionsNotAdvertised: sortedUnique([...sources.keys()].filter(name => !allTools.has(name))),
        advertisedWithoutSource: contracts.filter(contract => !contract.source).map(contract => contract.name),
        missingDeclaredOutputSchemas: contracts.filter(contract => contract.resultContract !== 'declared-output-schema').map(contract => contract.name),
        unclassifiedEffectSemantics: contracts.filter(contract => contract.effectHint === 'unclassified').map(contract => contract.name),
        advertisedWithoutReferencedOptionalService,
        advertisedWithoutCategory: contracts.filter(contract => contract.category === null).map(contract => contract.name),
      },
    };
  } finally {
    memoryStore.close();
  }
}

export function serializeMcpContractInventory(inventory: Awaited<ReturnType<typeof captureMcpContractInventory>>): string {
  return JSON.stringify(inventory, null, 2) + '\n';
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode !== '--write' && mode !== '--check') throw new Error('Use --write or --check');
  const inventory = await captureMcpContractInventory();
  const content = serializeMcpContractInventory(inventory);
  const docText = applyInventoryObservations(readFileSync(inventoryDoc, 'utf8'), inventory);
  if (mode === '--write') {
    await Bun.write(artifact, content);
    await Bun.write(inventoryDoc, docText);
  } else if (readFileSync(artifact, 'utf8') !== content) {
    throw new Error('MCP contract inventory differs; review the change and regenerate');
  } else if (readFileSync(inventoryDoc, 'utf8') !== docText) {
    throw new Error('MCP contract inventory doc is stale; run with --write');
  }
  for (const entry of inventory.modes) console.log(entry.id + ': ' + entry.count + ' tools, ' + entry.toolListJsonBytes + ' JSON bytes');
  for (const entry of inventory.toolProfiles) console.log('MCP_TOOL_PROFILE=' + entry.id + ': ' + entry.count + ' tools, ' + entry.toolListJsonBytes + ' JSON bytes');
  console.log('Unclassified effect hints: ' + inventory.gaps.unclassifiedEffectSemantics.length);
  console.log('Missing output schemas: ' + inventory.gaps.missingDeclaredOutputSchemas.length);
}
