# #225 executable packaging spike

Decision-free packaging study for #225, measured at `e4fdc74` on Linux x64
(Bun 1.4.4, Node v24.22.1). It changes no runtime behavior and picks no
packaging route; the route decision stays with the maintainer. AC-30 asks for
actual clean-host build/run evidence or blockers, with no unsupported platform
claims — every number below comes from a command run in this environment, and
the "Not measured here" section lists what this host cannot prove.

## Method

- **inventory**: filesystem scans of the installed tree (`find` for `*.node`
  and `*.wasm`, `du` per production dependency), `grep` over `src/` for
  runtime APIs, spawned host binaries, and filesystem contracts.
- **prototype builds**: `bun build --compile` and `bun build --target bun`
  per entry point (`src/index.ts`, `src/cli.ts`, `src/mcp/cli.ts`), plus
  cross-target compiles (`bun-darwin-arm64`, `bun-windows-x64`,
  `bun-linux-x64-musl`) that were produced but **not executed**.
- **cold start**: wall time from process spawn to the server's
  `runtime_listening` log line (50 ms poll), CLI `--help`/`doctor` wall time,
  and MCP time-to-first-stderr-line. Single-run figures on a shared host;
  treat them as order-of-magnitude, not benchmarks.
- **clean-host simulation**: bundles copied to a scratch directory with no
  `node_modules` and no `ui/dist`, then run from that cwd.

Reproduce the headline artifacts:

```bash
bun build --compile --external better-sqlite3 src/cli.ts --outfile wa-cli
bun build --target bun --external better-sqlite3 src/index.ts --outfile wa-server.js
cp -r node_modules/baileys-core/dist/wasm ./wasm   # beside the bundle
bun wa-server.js                                   # PORT env selects the port
```

## Inventory at e4fdc74

- **Entry points**: `src/index.ts` (server, `Bun.serve` + `hono/bun`
  `serveStatic`), `src/cli.ts`, `src/mcp/cli.ts`. `package.json` `build` only
  builds the UI via Vite; no server bundling exists today.
- **Production dependencies** (8, all pure JS/TS): `@google/genai` 14M,
  `@modelcontextprotocol/sdk` 6.2M, `@supabase/server` 960K,
  `@supabase/supabase-js` 784K, `@whiskeysockets/baileys` 4.7M, `hono` 2.9M,
  `pino` 1.3M, `qrcode` 856K. Whole `node_modules` is 236M (dev tooling
  included). The UI is a second install root: 720 packages / 628M at build
  time, producing `ui/dist` at 4.8M across 122 files.
- **Native addons**: exactly one `*.node` file in the entire installed tree —
  `@oxlint`'s binding, dev-only. No production dependency ships a native
  addon, so no per-platform prebuild matrix is needed for the app itself.
- **Runtime assets**: `baileys-core` (a Baileys dependency) ships
  `dist/wasm/simd.wasm` and `dist/wasm/nosimd.wasm` (1.3M each), loaded at
  runtime with `readFileSync(new URL("./wasm/simd.wasm", import.meta.url))`.
  The resolver has no path override (env flags only force the no-SIMD
  variant). pglite's WASM is dev-only (tests).
- **Bun-native surface**: `bun:sqlite` is imported across the persistence
  layer; `Bun.serve` (2 sites), `Bun.spawn`/`spawnSync`, `Bun.file`/`write`,
  `hono/bun`, and a `from 'bun'` builtin import
  (`src/domain/redis-cache.ts:10`). This is a runtime commitment, not a
  packaging detail — see the Node routes below.
- **Host binaries spawned at runtime**: `ffmpeg` (voice transcode,
  `src/ai/voice-synthesizer.ts`), `cwebp` (sticker conversion,
  `src/server/api.ts`), `gcloud` (Google project/token probes), a Python
  media worker (`src/agent/media-service.ts`), `/bin/df` (session-ownership
  probe), and `git` (changelog history). All are feature-gated except the
  `df`/`git` probes; no packaging route removes them — they become documented
  host requirements or separately bundled sidecars.
- **Filesystem contracts**: the UI is served from `./ui/dist` and runtime
  state (`data/*.sqlite`, `session/`) is created relative to the **cwd**, not
  the executable. `doctor`'s Baileys-patch check reads the on-disk
  `node_modules` patch state.
- **Build-time mutation**: `postinstall` runs `patch-baileys.mjs` against
  `node_modules` (pinned to Baileys 7.x). Any packaging route must apply the
  patch before bundling; the bundled code then carries the patched Baileys.
- **Optional peer**: Baileys' unused sqlite auth-state module dynamically
  imports `better-sqlite3` (not installed; the app uses
  `useMultiFileAuthState`). Bundlers resolve it statically and fail unless it
  is marked external — proven below.

## Route A: `bun build --compile` (single-file executable)

Produced artifacts (Linux x64 host): `wa-cli` 114M, `wa-mcp` 114M,
`wa-server` 115M; cross-compiled `wa-cli` for darwin-arm64 95M,
windows-x64 120M, linux-x64-musl 108M (produced only, not executed).
Build time ~5–8 s per entry. The Bun runtime dominates the size.

**Blocker, proven**: every compiled binary crashes before `main` with
`WasmAssetReadError: Unable to read baileys-core WASM asset at
file:///$bunfs/root/wasm/simd.wasm`. The loader's fixed
`./wasm/simd.wasm` URL resolves inside Bun's virtual `$bunfs`, where the
asset was never embedded (it is read via `fs`, not imported). Embedding via
`import … with { type: 'file' }` does not fix it: a probe binary showed the
embedded file lands at `/$bunfs/root/simd-<hash>.wasm` (hashed, flattened),
`readFileSync` on that path works (1,280,588 bytes), but the loader's
URL-relative read still misses. There is no valid cold-start number for this
route until the asset resolves.

Remedies, in increasing invasiveness: (1) extend the existing
`patch-baileys.mjs` pattern to patch `baileys-core`'s resolver to an
execPath-relative `wasm/` directory shipped beside the binary; (2) patch the
resolver to an embedded-file import so the WASM rides inside the binary;
(3) upstream a resolver override in `baileys-core`. All three are code
changes for the maintainer to choose between; none is packaging-only.

Also required: `--external better-sqlite3` (without it the build fails
resolving the optional peer; with it, the dead code path stays dead).

## Route B: Bun bundle + vendored Bun runtime

`bun build --target bun` produces one JS file per entry: cli 9.5M, server
11M (6.6M minified; gzip 1.72M / 1.35M), mcp 9.5M. Ship `wasm/` (2.5M),
`ui/dist` (4.8M) and the document worker
`workers/media-python/document_worker.py` beside the bundle and run with a
vendored or host Bun. The worker path is resolved relative to the module
file (`src/agent/media-service.ts`, `../../workers/media-python/`), so in a
bundle it must sit at that same relative location from the bundle file, or
owner document ingestion fails (HTTP 422) instead of extracting text; a
bundle-relative or configurable worker path is part of the clean-host
changes below.

**Proven working today with zero code changes** (wasm beside the bundle):

- Server cold start to `runtime_listening`: **1.90 s**; UI root serves 200
  from the install cwd.
- CLI `--help`: 3.03 s (source-run baseline 3.47 s); `doctor --preflight`
  passes from the install cwd in 1.88 s, including WAL-verified SQLite.
- MCP entry reaches its pairing gate in ≤4 s; a full `initialize` round-trip
  needs a paired session and was not measured.
- SQLite databases are created and written by the bundle (`bun:sqlite` is
  native to the runtime).

**Gaps proven from a foreign cwd** (scratch dir, no `node_modules`, no
`ui/dist`): the UI returns 404 (cwd-relative `./ui/dist`), `data/` and
`session/` are created in the cwd, and `doctor` reports "Baileys protocol
patch missing" because its check reads on-disk `node_modules` state even
though the bundle inlines the patched code. Remedies are small and local:
resolve `ui/dist` and the data directory relative to the bundle/executable
(or an env override), resolve the document worker the same way, and make
the doctor patch check verify inlined patch markers when running bundled.

## Route C: Node SEA

**Blocked at bundle time.** `bun build --target node` refuses the codebase:
`Browser build cannot import Bun builtin: "bun"` at
`src/domain/redis-cache.ts:10`. Past that import sit `bun:sqlite`,
`Bun.serve`, and `hono/bun`. SEA (available in Node 24 via
`--experimental-sea-config`) embeds a single Node script, so this route
requires a runtime port first (`node:sqlite`, a Node HTTP adapter,
`child_process` spawns) — a product decision, not a packaging step. No
artifact sizes exist to report.

## Route D: pkg-style Node snapshot

`@yao-pkg/pkg` 6.26.3 (the maintained fork; `vercel/pkg` is archived) is
available, but it packages Node applications and inherits Route C's wall
verbatim: the Node bundle does not build. Its snapshot filesystem would
additionally need the `baileys-core` WASM declared as assets. Blocked by the
same build-time failure; no artifact to measure.

## Comparison

| Route | Artifact | Runs today | Cold start | Blockers |
| --- | --- | --- | --- | --- |
| A. `bun --compile` | 114–120M single file | No | — (crashes pre-main) | baileys-core WASM resolver patch; `better-sqlite3` external |
| B. Bun bundle + runtime | 9.5–11M JS + 2.5M wasm + 4.8M UI | Yes | server 1.90 s; CLI ~3 s | cwd-relative `ui/dist`/`data/`; doctor patch check |
| C. Node SEA | — | No | — | Bun-builtin imports; needs a Node port |
| D. pkg | — | No | — | Same Node wall as C |

Every route keeps the host-binary requirements (ffmpeg, cwebp, gcloud,
python3, git, df) for their features, and every route must apply
`patch-baileys.mjs` before bundling.

## Not measured here

- Windows/macOS execution (artifacts produced only; no claim they run).
- A paired WhatsApp session under any route (pairing needs a real scan), and
  therefore the MCP full `initialize` round-trip and live message paths.
- The Docker/container route (Docker cannot run in this environment).
- Code signing, notarization, installers, and auto-update mechanics.
- Cold start under load, and startup on slower disks; figures above are
  single-run on a shared Linux host.

## Decision space for the maintainer

Route B is shippable now: four small, local code changes (bundle-relative
asset/data resolution, a bundle-relative or configurable document-worker
path, bundle-aware doctor patch check) turn the proven bundle into a
clean-host artifact. Route A becomes the true single-file
option after one `baileys-core` resolver patch in the existing
`patch-baileys.mjs` pattern, at ~10× the artifact size. Routes C and D only
open if a Node runtime port is ever wanted for its own sake. This spike
recommends no route; it records what each one costs.
