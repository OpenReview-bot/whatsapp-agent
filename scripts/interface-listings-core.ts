/**
 * #1061: source-derived listings of the agent's public surfaces, so a change to one shows up in a
 * pull request as a reviewable diff of a plain text file instead of hiding inside a feature PR.
 *
 * Every listing is read from the source itself and never kept by hand:
 * - `cli.txt`: the command names the CLI dispatches (`CLI_COMMANDS` in src/cli.ts);
 * - `http-routes.txt`: every Hono route registration under src/, as `METHOD path  file` (`ALL` for a
 *   catch-all). A path held in a constant, or built from one with `${NAME}` or `+`, is resolved when
 *   the constant is a path in the same file; anything else is listed as written;
 * - `mcp-tools.txt`: the MCP tool names, taken from the generated contract inventory so the tool
 *   list has one source.
 * Output is sorted and has no timestamps, so the same source always gives the same bytes.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const LISTINGS_DIR = 'docs/architecture/interfaces';
export const REGENERATE_COMMAND = 'bun run interfaces:write';

/** `.get('/x'`, `.post(\`${BASE}/y\``: a method call whose first argument is a path literal. `.all` is a catch-all route. */
const ROUTE_CALL = /\.(get|post|put|patch|delete|all)\(\s*(['"`])((?:\/|\$\{)[^'"`]*)\2/g;
/** A path constant: `const BASE = '/api/x'` or `const PATH = \`${BASE}/y\``. */
const PATH_CONST = /\bconst\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(['"`])((?:\/|\$\{)[^'"`]*)\2/g;
/**
 * `.get(PATH,` or `.get(PATH + '/:id/history',`: a route whose path starts with a constant, maybe with
 * more parts joined by `+`. Kept only when that first constant is a path in the same file.
 */
const ROUTE_CONST_CALL =
  /\.(get|post|put|patch|delete|all)\(\s*([A-Za-z_]\w*(?:\s*\+\s*(?:[A-Za-z_]\w*|'[^'\n]*'|"[^"\n]*"|`[^`\n]*`))*)\s*,/g;
const JOINED_PART = /[A-Za-z_]\w*|'[^'\n]*'|"[^"\n]*"|`[^`\n]*`/g;
const CLI_COMMANDS = /const CLI_COMMANDS = new Set\(\[([^\]]*)\]\)/;

export interface InterfaceListing {
  readonly file: string;
  readonly lines: readonly string[];
}

function header(what: string, source: string): string[] {
  return [
    `# ${what}`,
    `# Generated from ${source}. Do not edit; run \`${REGENERATE_COMMAND}\`.`,
    '',
  ];
}

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(path);
  }
  return files;
}

export function cliListing(rootDir: string): InterfaceListing {
  const match = CLI_COMMANDS.exec(readFileSync(join(rootDir, 'src/cli.ts'), 'utf8'));
  if (!match) throw new Error('CLI_COMMANDS was not found in src/cli.ts');
  const names = [...(match[1] ?? '').matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '').filter(Boolean);
  return { file: 'cli.txt', lines: [...header('CLI commands', 'CLI_COMMANDS in src/cli.ts'), ...[...new Set(names)].toSorted()] };
}

function pathConstants(text: string): Map<string, string> {
  const raw = new Map<string, string>();
  for (const m of text.matchAll(PATH_CONST)) raw.set(m[1] ?? '', m[3] ?? '');
  const resolved = new Map<string, string>();
  for (const [name, value] of raw) resolved.set(name, value);
  for (let pass = 0; pass < 4; pass += 1) {
    for (const [name, value] of resolved) resolved.set(name, substitute(value, resolved));
  }
  return new Map([...resolved].filter(([, value]) => value.startsWith('/')));
}

function substitute(path: string, constants: ReadonlyMap<string, string>): string {
  return path.replace(/\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}/g, (whole, name: string) => constants.get(name) ?? whole);
}

/**
 * The path of `BASE + '/x' + kind`: constants and literals are filled in, and any other name is kept
 * as `${name}` so the listing still shows where the path varies. Undefined unless BASE is a path.
 */
function joinedPath(expression: string, constants: ReadonlyMap<string, string>): string | undefined {
  const parts = expression.match(JOINED_PART) ?? [];
  const first = constants.get(parts[0] ?? '');
  if (!first) return undefined;
  const rest = parts.slice(1).map((part) => {
    if (/^['"`]/.test(part)) return substitute(part.slice(1, -1), constants);
    return constants.get(part) ?? `\${${part}}`;
  });
  return first + rest.join('');
}

/** Routes in one file's text. Exported for tests. */
export function routesInText(text: string, file: string): string[] {
  const constants = pathConstants(text);
  const routes: string[] = [];
  for (const m of text.matchAll(ROUTE_CALL)) {
    const path = substitute(m[3] ?? '', constants);
    // A template that is not a path (a Map key such as `${a}:${b}`) is not a route.
    if (path.startsWith('/') || /^\$\{[^}]+\}\//.test(path)) routes.push(`${(m[1] ?? '').toUpperCase()} ${path}  ${file}`);
  }
  for (const m of text.matchAll(ROUTE_CONST_CALL)) {
    const path = joinedPath(m[2] ?? '', constants);
    if (path) routes.push(`${(m[1] ?? '').toUpperCase()} ${path}  ${file}`);
  }
  return routes;
}

export function httpListing(rootDir: string): InterfaceListing {
  const routes = new Set<string>();
  for (const path of sourceFiles(join(rootDir, 'src'))) {
    const file = relative(rootDir, path).split(sep).join('/');
    for (const route of routesInText(readFileSync(path, 'utf8'), file)) routes.add(route);
  }
  return { file: 'http-routes.txt', lines: [...header('HTTP routes', 'route registrations under src/'), ...[...routes].toSorted()] };
}

export function mcpListing(rootDir: string): InterfaceListing {
  const parsed: unknown = JSON.parse(readFileSync(join(rootDir, 'docs/architecture/mcp-contract-inventory.json'), 'utf8'));
  const contracts = parsed && typeof parsed === 'object' && 'contracts' in parsed ? parsed.contracts : undefined;
  if (!Array.isArray(contracts)) throw new Error('mcp-contract-inventory.json has no contracts list');
  const names: string[] = [];
  for (const contract of contracts) {
    if (contract && typeof contract === 'object' && 'name' in contract && typeof contract.name === 'string') names.push(contract.name);
  }
  return { file: 'mcp-tools.txt', lines: [...header('MCP tools', 'docs/architecture/mcp-contract-inventory.json'), ...[...new Set(names)].toSorted()] };
}

export function buildListings(rootDir: string): InterfaceListing[] {
  return [cliListing(rootDir), httpListing(rootDir), mcpListing(rootDir)];
}

export function renderListing(listing: InterfaceListing): string {
  return `${listing.lines.join('\n')}\n`;
}

/** Lines added (+) and removed (-) between the committed listing and the fresh one. */
export function listingDrift(committed: string | undefined, fresh: string): string[] {
  const before = new Set((committed ?? '').split('\n').filter((line) => line && !line.startsWith('#')));
  const after = new Set(fresh.split('\n').filter((line) => line && !line.startsWith('#')));
  return [
    ...[...before].filter((line) => !after.has(line)).map((line) => `- ${line}`),
    ...[...after].filter((line) => !before.has(line)).map((line) => `+ ${line}`),
  ];
}
