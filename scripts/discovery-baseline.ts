import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { readFileSync } from 'node:fs';
import { createWhatsAppMcpServer, type WhatsAppMcpServerDeps } from '../src/mcp/server';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiProvider } from '../src/ai/providers/gemini-provider';
import { CAPABILITY_CONTRACT_VERSION, describeCapabilities } from '../src/agent/capability-contract';

/**
 * #207 option 1B: decision-free discovery baseline study.
 *
 * Measures only what needs no #206 picks: the current full-discovery cost of
 * MCP tools/list under every permitsTool scope state, token estimates under a
 * stated counting method, tools/list and describeCapabilities latency, the
 * #203 inventory size, and simulated flat-list paging over today's advertised
 * order for a deterministic set of representative tasks. This is sizing
 * evidence for #206 decision 4. It implements no progressive discovery, picks
 * no cursor/taxonomy/scope design, and makes no enablement claim (AC-12's
 * task-success and safety clauses stay with the post-#206 benchmark).
 */

const repositoryRoot = new URL('../', import.meta.url);
const inventoryArtifact = new URL('docs/architecture/mcp-contract-inventory.json', repositoryRoot);
const reportArtifact = new URL('docs/architecture/discovery-baseline-207.md', repositoryRoot);
const dataArtifact = new URL('docs/architecture/discovery-baseline-207.json', repositoryRoot);

const failOnInvocation = async (): Promise<never> => {
  throw new Error('Discovery baseline must not invoke business operations');
};

/**
 * Token counting method (reproducible, tokenizer-free): estimated tokens =
 * ceil(code points / 4) over the exact JSON text a client receives. This is
 * the chars/4 heuristic, stated so any reader can recompute it from the raw
 * bytes; it approximates English-heavy JSON and is not a provider count.
 * AC-12's "tokens where available" is therefore reported as bytes (exact)
 * plus this estimate, never as a measured provider usage.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let codePoints = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.codePointAt(index) ?? 0;
    if (code > 0xffff) index++;
    codePoints++;
  }
  return Math.ceil(codePoints / 4);
}

export interface PagingResult {
  calls: number;
  bytesTransferred: number;
  pagesTotal: number;
}

/**
 * Simulated paging over today's flat advertised order: a client fetches pages
 * sequentially until every needed tool has been seen. Bytes transferred sum
 * the per-tool JSON bytes of fetched pages (the {"tools":[...]} wrapper is
 * excluded; it adds a constant ~10 bytes per page in the real payload).
 */
export function simulatePaging(
  tools: readonly { name: string; bytes: number }[],
  needed: readonly string[],
  pageSize: number,
): PagingResult {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error('page size must be a positive integer');
  const advertised = new Set(tools.map((tool) => tool.name));
  for (const name of needed) {
    if (!advertised.has(name)) throw new Error('needed tool is not advertised: ' + name);
  }
  const pagesTotal = Math.ceil(tools.length / pageSize);
  if (needed.length === 0) return { calls: 0, bytesTransferred: 0, pagesTotal };
  const remaining = new Set(needed);
  let bytesTransferred = 0;
  for (let page = 0; page < pagesTotal; page++) {
    const slice = tools.slice(page * pageSize, (page + 1) * pageSize);
    bytesTransferred += slice.reduce((sum, tool) => sum + tool.bytes, 0);
    for (const tool of slice) remaining.delete(tool.name);
    if (remaining.size === 0) return { calls: page + 1, bytesTransferred, pagesTotal };
  }
  throw new Error('unreachable: needed tools verified advertised');
}

/** Deterministic representative tasks: tool-selection jobs a client actually performs. */
export const TASK_FIXTURES: readonly { id: string; description: string; tools: readonly string[] }[] = [
  { id: 'triage-unread', description: 'Find unread chats and read the newest thread', tools: ['whatsapp_list_chats', 'whatsapp_get_messages'] },
  { id: 'status-check', description: 'Check connection and runtime status', tools: ['whatsapp_get_status'] },
  { id: 'memory-recall', description: 'Recall prior context about a contact', tools: ['whatsapp_search_chat_memory', 'whatsapp_get_contact_dossier'] },
  { id: 'crm-overview', description: 'Review CRM totals and conversation metrics', tools: ['whatsapp_get_crm_overview', 'whatsapp_get_conversation_metrics'] },
  { id: 'sales-pipeline-review', description: 'Inspect the sales pipeline', tools: ['whatsapp_get_sales_pipeline'] },
  { id: 'approve-draft', description: 'Review the queue and approve a drafted reply', tools: ['whatsapp_list_chats', 'whatsapp_approve_draft'] },
  { id: 'send-followup', description: 'Read a thread and send a follow-up message', tools: ['whatsapp_get_messages', 'whatsapp_send_message'] },
  { id: 'tag-management', description: 'List tags and create a new one', tools: ['whatsapp_list_tags', 'whatsapp_create_tag'] },
  { id: 'automation-setup', description: 'List automations and create a new one', tools: ['whatsapp_list_automations', 'whatsapp_create_automation'] },
  { id: 'usage-audit', description: 'Audit usage and run a read-only SQL check', tools: ['whatsapp_get_usage_summary', 'whatsapp_query_sql_readonly'] },
  { id: 'reader-attach', description: 'The G04 scoped-reader attach surface', tools: ['whatsapp_get_status', 'whatsapp_list_chats', 'whatsapp_get_messages', 'whatsapp_search_chat_memory'] },
  { id: 'catalog-upsert', description: 'Upsert a sales product (late in advertised order)', tools: ['whatsapp_get_sales_pipeline', 'whatsapp_upsert_sales_product'] },
];

export const PAGE_SIZES: readonly number[] = [5, 10, 20, 50];

function toolNamesIn(text: string): string[] {
  return [...text.matchAll(/'(whatsapp_[a-z0-9_]+)'/g)].map((item) => item[1] ?? '').filter(Boolean);
}

/** The owner-reader allowlists, read from their single source like the #203 inventory does. */
function readerAllowlists(): { read: ReadonlySet<string>; write: ReadonlySet<string> } {
  const source = readFileSync(new URL('src/server/runtime-attach.ts', repositoryRoot), 'utf8');
  const match = /export function runtimeAttachAllowedTools\(write: boolean(?:, pair = false)?\)[\s\S]*?const readOnly = \[([^\]]+)\][\s\S]*?return new Set\(write \? \[\.\.\.readOnly, ([^\]]+)\] : readOnly\)/.exec(source);
  if (!match?.[1] || !match[2]) throw new Error('Cannot locate runtimeAttachAllowedTools');
  const read = toolNamesIn(match[1]);
  const writeExtra = toolNamesIn(match[2]);
  if (read.length === 0 || writeExtra.length === 0) throw new Error('Invalid reader allowlists');
  return { read: new Set(read), write: new Set([...read, ...writeExtra]) };
}

type ListedTool = Awaited<ReturnType<Client['listTools']>>['tools'][number];

interface ScopeStateSpec {
  id: string;
  readOnly?: boolean;
  allowedTools?: ReadonlySet<string>;
  permits: string;
}

function scopeStateSpecs(): ScopeStateSpec[] {
  const { read, write } = readerAllowlists();
  return [
    { id: 'full', permits: 'readOnly off, no allowlist (standalone-managed)' },
    { id: 'read-only', readOnly: true, permits: 'readOnly on, no allowlist (standalone-none)' },
    { id: 'allowlist-reader', allowedTools: read, permits: 'allowlist = reader set, readOnly off' },
    { id: 'allowlist-reader-write', allowedTools: write, permits: 'allowlist = reader+write set, readOnly off' },
    { id: 'read-only+allowlist-reader', readOnly: true, allowedTools: read, permits: 'readOnly on, allowlist = reader set (g04-scoped-reader)' },
    { id: 'read-only+allowlist-reader-write', readOnly: true, allowedTools: write, permits: 'readOnly on, allowlist = reader+write set (read filter dominates)' },
    { id: 'allowlist-empty', allowedTools: new Set<string>(), permits: 'allowlist = empty set, readOnly off' },
  ];
}

function baseDeps(memoryStore: MemoryStore, moderatorAgent: ModeratorAgent): WhatsAppMcpServerDeps {
  return {
    memoryStore,
    moderatorAgent,
    whatsappClient: {
      getState: () => ({ state: 'disconnected', updatedAt: 0 }),
      sendMessage: failOnInvocation,
      sendReaction: failOnInvocation,
    },
  };
}

async function withClient<T>(deps: WhatsAppMcpServerDeps, run: (client: Client) => Promise<T>): Promise<T> {
  const server = createWhatsAppMcpServer(deps);
  const client = new Client({ name: 'discovery-baseline', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

async function listTools(deps: WhatsAppMcpServerDeps): Promise<ListedTool[]> {
  return withClient(deps, async (client) => (await client.listTools()).tools);
}

interface LatencySeries {
  samples: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  meanMs: number;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function summarize(samplesMs: number[]): LatencySeries {
  const sorted = [...samplesMs].toSorted((a, b) => a - b);
  const at = (quantile: number): number => sorted[Math.min(sorted.length - 1, Math.floor(quantile * sorted.length))] ?? 0;
  const round = roundMs;
  return {
    samples: sorted.length,
    minMs: round(sorted[0] ?? 0),
    p50Ms: round(at(0.5)),
    p95Ms: round(at(0.95)),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
    meanMs: round(sorted.reduce((sum, value) => sum + value, 0) / Math.max(1, sorted.length)),
  };
}

async function measureToolsListLatency(deps: WhatsAppMcpServerDeps, iterations: number): Promise<LatencySeries> {
  return withClient(deps, async (client) => {
    for (let warm = 0; warm < 5; warm++) await client.listTools();
    const samples: number[] = [];
    for (let index = 0; index < iterations; index++) {
      const start = performance.now();
      await client.listTools();
      samples.push(performance.now() - start);
    }
    return summarize(samples);
  });
}

function measureDescribeLatency(present: () => boolean, batches: number): LatencySeries {
  const perBatch = 1000;
  const samples: number[] = [];
  for (let batch = 0; batch < batches; batch++) {
    const start = performance.now();
    for (let index = 0; index < perBatch; index++) describeCapabilities(present);
    samples.push((performance.now() - start) / perBatch);
  }
  return summarize(samples);
}

interface InventoryShape {
  modes: { id: string; count: number; toolListJsonBytes: number }[];
  contracts: { schema: unknown }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseInventory(text: string): InventoryShape {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || !Array.isArray(parsed.modes) || !Array.isArray(parsed.contracts)) {
    throw new Error('MCP contract inventory has no valid modes/contracts lists');
  }
  const modes = parsed.modes.map((mode: unknown) => {
    if (!isRecord(mode) || typeof mode.id !== 'string' || typeof mode.count !== 'number' || typeof mode.toolListJsonBytes !== 'number') {
      throw new Error('MCP contract inventory mode is malformed');
    }
    return { id: mode.id, count: mode.count, toolListJsonBytes: mode.toolListJsonBytes };
  });
  const contracts = parsed.contracts.map((contract: unknown) => {
    if (!isRecord(contract) || !('schema' in contract)) throw new Error('MCP contract inventory contract is malformed');
    return { schema: contract.schema };
  });
  return { modes, contracts };
}

export async function captureDiscoveryBaseline(options: { latencyIterations?: number } = {}) {
  const latencyIterations = options.latencyIterations ?? 100;
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  const moderatorAgent = new ModeratorAgent(new GeminiProvider({ generateContent: failOnInvocation, setUnifiedModel: () => {}, isConfigured: () => true }), memoryStore);
  try {
    const base = baseDeps(memoryStore, moderatorAgent);
    const scopeStates = [];
    let fullTools: ListedTool[] = [];
    for (const spec of scopeStateSpecs()) {
      const tools = await listTools({ ...base, readOnly: spec.readOnly, allowedTools: spec.allowedTools });
      if (spec.id === 'full') fullTools = tools;
      const payload = JSON.stringify({ tools });
      scopeStates.push({
        id: spec.id,
        permits: spec.permits,
        count: tools.length,
        toolListJsonBytes: Buffer.byteLength(payload),
        estimatedTokens: estimateTokens(payload),
        names: tools.map((tool) => tool.name),
      });
    }
    const full = scopeStates.find((state) => state.id === 'full');
    if (!full) throw new Error('full scope state missing');
    const perTool = fullTools.map((tool) => ({ name: tool.name, bytes: Buffer.byteLength(JSON.stringify(tool)) }));
    const topTools = [...perTool].toSorted((a, b) => b.bytes - a.bytes).slice(0, 10)
      .map((tool) => ({
        name: tool.name,
        bytes: tool.bytes,
        estimatedTokens: estimateTokens(JSON.stringify(fullTools.find((entry) => entry.name === tool.name))),
      }));
    const tasks = TASK_FIXTURES.map((fixture) => {
      const paging: Record<string, PagingResult> = {};
      for (const pageSize of PAGE_SIZES) paging[String(pageSize)] = simulatePaging(perTool, fixture.tools, pageSize);
      return {
        id: fixture.id,
        description: fixture.description,
        tools: [...fixture.tools],
        fullMode: { calls: 1, bytesTransferred: full.toolListJsonBytes, estimatedTokens: full.estimatedTokens },
        paging,
      };
    });
    const inventoryText = readFileSync(inventoryArtifact, 'utf8');
    const inventory = parseInventory(inventoryText);
    const capabilitiesPayload = JSON.stringify({
      contractVersion: CAPABILITY_CONTRACT_VERSION,
      capabilities: describeCapabilities(() => true),
    });
    const capabilitiesPayloadNone = JSON.stringify({
      contractVersion: CAPABILITY_CONTRACT_VERSION,
      capabilities: describeCapabilities(() => false),
    });
    return {
      schemaVersion: 1,
      issue: 207,
      study: 'option-1B decision-free baseline (feeds #206 decision 4)',
      method: {
        bytes: 'Buffer.byteLength(JSON.stringify({ tools })) over the real SDK tools/list result via InMemoryTransport, same construction as scripts/mcp-contract-inventory.ts (#203)',
        tokenCounting: 'estimated tokens = ceil(code points / 4) (chars/4 heuristic) over the exact payload text; bytes are exact, tokens are an estimate, no provider usage measured',
        latency: 'tools/list: warmup 5, then sequential client.listTools() samples over InMemoryTransport (no network); describeCapabilities: batches of 1000 in-process calls, reported per call',
        paging: 'simulated over today\'s flat advertised order, sequential page fetches until every needed tool is seen; per-tool JSON bytes summed, wrapper excluded',
        scopeStates: 'permitsTool quadrants: readOnly on/off x allowedTools unset/reader/reader+write/empty, allowlists read from runtimeAttachAllowedTools',
      },
      scopeStates,
      pageSizes: [...PAGE_SIZES],
      topToolsBySchemaBytes: topTools,
      tasks,
      inventory: {
        fileBytes: Buffer.byteLength(inventoryText),
        contractCount: inventory.contracts.length,
        contractSchemaBytesTotal: inventory.contracts.reduce(
          (sum, contract) => sum + Buffer.byteLength(JSON.stringify(contract.schema)),
          0,
        ),
        modes: inventory.modes.map((mode) => ({ id: mode.id, count: mode.count, toolListJsonBytes: mode.toolListJsonBytes })),
      },
      capabilities: {
        payloadBytes: Buffer.byteLength(capabilitiesPayload),
        payloadBytesNonePresent: Buffer.byteLength(capabilitiesPayloadNone),
        estimatedTokens: estimateTokens(capabilitiesPayload),
      },
      latency: {
        toolsList: await measureToolsListLatency(base, latencyIterations),
        describeCapabilitiesAllPresent: measureDescribeLatency(() => true, Math.max(5, Math.floor(latencyIterations / 5))),
        describeCapabilitiesNonePresent: measureDescribeLatency(() => false, Math.max(5, Math.floor(latencyIterations / 5))),
      },
    };
  } finally {
    memoryStore.close();
  }
}

type Baseline = Awaited<ReturnType<typeof captureDiscoveryBaseline>>;

function renderReport(baseline: Baseline, headSha: string): string {
  const lines: string[] = [];
  lines.push('# #207 discovery baseline (option 1B)');
  lines.push('');
  lines.push('Decision-free sizing study for #206 decision 4, measured at `' + headSha + '`.');
  lines.push('It implements no progressive discovery and makes no enablement claim;');
  lines.push('AC-12 task-success and safety verdicts belong to the post-#206 benchmark.');
  lines.push('');
  lines.push('## Method');
  lines.push('');
  for (const [key, value] of Object.entries(baseline.method)) lines.push('- **' + key + '**: ' + value);
  lines.push('');
  lines.push('Reproduce: `bun --no-env-file scripts/discovery-baseline.ts --write` (regenerates this report and `discovery-baseline-207.json`); `bun test tests/discovery-baseline.test.ts` pins the deterministic fields.');
  lines.push('');
  lines.push('## tools/list payload per permitsTool scope state');
  lines.push('');
  lines.push('| Scope state | Permits | Tools | Payload bytes | Est. tokens (chars/4) |');
  lines.push('| --- | --- | ---: | ---: | ---: |');
  for (const state of baseline.scopeStates) {
    lines.push('| ' + state.id + ' | ' + state.permits + ' | ' + state.count + ' | ' + state.toolListJsonBytes + ' | ' + state.estimatedTokens + ' |');
  }
  lines.push('');
  lines.push('## Largest tool schemas (full mode)');
  lines.push('');
  lines.push('| Tool | Schema bytes | Est. tokens |');
  lines.push('| --- | ---: | ---: |');
  for (const tool of baseline.topToolsBySchemaBytes) lines.push('| ' + tool.name + ' | ' + tool.bytes + ' | ' + tool.estimatedTokens + ' |');
  lines.push('');
  lines.push('## #203 inventory size');
  lines.push('');
  lines.push('- Inventory file bytes: ' + baseline.inventory.fileBytes);
  lines.push('- Contracts: ' + baseline.inventory.contractCount + '; summed contract schema bytes: ' + baseline.inventory.contractSchemaBytesTotal);
  for (const mode of baseline.inventory.modes) lines.push('- Mode ' + mode.id + ': ' + mode.count + ' tools, ' + mode.toolListJsonBytes + ' bytes');
  lines.push('');
  lines.push('## describeCapabilities');
  lines.push('');
  lines.push('- Payload bytes (all dependencies present): ' + baseline.capabilities.payloadBytes + ' (est. ' + baseline.capabilities.estimatedTokens + ' tokens)');
  lines.push('- Payload bytes (none present): ' + baseline.capabilities.payloadBytesNonePresent);
  lines.push('');
  lines.push('## Latency (in-memory transport, this machine; environment-dependent)');
  lines.push('');
  lines.push('p50 is the steady-state cost; p95/max include runtime (GC/scheduling) pauses observed on this VM and move with machine load. Raw samples regenerate with the harness.');
  lines.push('');
  lines.push('| Series | Samples | p50 ms | p95 ms | max ms | mean ms |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
  const latencyRows: [string, LatencySeries][] = [
    ['tools/list (full)', baseline.latency.toolsList],
    ['describeCapabilities (all present)', baseline.latency.describeCapabilitiesAllPresent],
    ['describeCapabilities (none present)', baseline.latency.describeCapabilitiesNonePresent],
  ];
  for (const [label, series] of latencyRows) {
    lines.push('| ' + label + ' | ' + series.samples + ' | ' + series.p50Ms + ' | ' + series.p95Ms + ' | ' + series.maxMs + ' | ' + series.meanMs + ' |');
  }
  lines.push('');
  lines.push('## Representative tasks: full mode vs simulated flat paging');
  lines.push('');
  lines.push('Full mode is always 1 call carrying the whole payload. Paging cells are calls / bytes transferred until every needed tool has been seen.');
  lines.push('');
  lines.push('| Task | Tools needed | Full bytes | ' + baseline.pageSizes.map((size) => 'Page ' + size).join(' | ') + ' |');
  lines.push('| --- | --- | ---: | ' + baseline.pageSizes.map(() => '---:').join(' | ') + ' |');
  for (const task of baseline.tasks) {
    const cells = baseline.pageSizes.map((size) => {
      const paged = task.paging[String(size)];
      return paged ? paged.calls + ' / ' + paged.bytesTransferred : '-';
    });
    lines.push('| ' + task.id + ' | ' + task.tools.join(', ') + ' | ' + task.fullMode.bytesTransferred + ' | ' + cells.join(' | ') + ' |');
  }
  lines.push('');
  lines.push('## Reading for #206 decision 4');
  lines.push('');
  const fullState = baseline.scopeStates.find((state) => state.id === 'full');
  const readState = baseline.scopeStates.find((state) => state.id === 'read-only');
  lines.push('- The scope filter already in `permitsTool` is the cheapest discovery lever measured: read-only scope cuts the payload from ' + (fullState?.toolListJsonBytes ?? 0) + ' to ' + (readState?.toolListJsonBytes ?? 0) + ' bytes with no protocol change; an allowlist cuts it to the reader payload above.');
  lines.push('- Flat paging only wins when a task\'s tools sit early in advertised order; tasks whose tools sit late (see catalog-upsert) transfer nearly the full payload across many calls. Page size trades calls against bytes roughly linearly in this simulation because order carries no task locality — that is the gap a taxonomy (#204) would have to close.');
  lines.push('- tools/list latency is dominated by payload construction/serialization at this size, not transport; describeCapabilities is roughly two to three orders of magnitude cheaper per call at p50 and its payload is negligible next to one tools/list response.');
  lines.push('- Token figures are chars/4 estimates over exact bytes. A provider-tokenizer count (brief decision 3) can replace the estimator without changing the harness shape.');
  lines.push('');
  return lines.join('\n');
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode !== '--write' && mode !== '--json') throw new Error('Use --write or --json');
  const baseline = await captureDiscoveryBaseline();
  if (mode === '--json') {
    console.log(JSON.stringify(baseline, null, 2));
  } else {
    const headSha = (await new Response(Bun.spawn(['git', 'rev-parse', '--short', 'HEAD'], { cwd: repositoryRoot.pathname }).stdout).text()).trim();
    await Bun.write(dataArtifact, JSON.stringify(baseline, null, 2) + '\n');
    await Bun.write(reportArtifact, renderReport(baseline, headSha));
    for (const state of baseline.scopeStates) console.log(state.id + ': ' + state.count + ' tools, ' + state.toolListJsonBytes + ' bytes, ~' + state.estimatedTokens + ' tokens');
    console.log('tools/list p50 ' + baseline.latency.toolsList.p50Ms + 'ms p95 ' + baseline.latency.toolsList.p95Ms + 'ms');
  }
}
