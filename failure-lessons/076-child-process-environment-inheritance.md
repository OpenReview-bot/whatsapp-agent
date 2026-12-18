# FL-076: Child Process Environment Inheritance

## Context
Every spawn surface in the runtime: MCP stdio transports in `src/mcp/client-manager.ts`, media conversion in `src/agent/media-service.ts`, model calls in `src/ai/gemini-client.ts`, voice synthesis in `src/ai/voice-synthesizer.ts`, and changelog history reads in `src/changelog/git-history.ts`. Mined from PR #449 (refs #441, white-box security audit, landed `5fe7cf1`).

## What happened
`createTransport` spread all of `process.env` into the stdio child whenever a server configured any `env` vars. A probe stdio server received 59 variables, including `GEMINI_API_KEY`, `META_CLOUD_ACCESS_TOKEN` and `AGENT_DASHBOARD_TOKEN`, none of which it had been configured with. With no `server.env` at all the SDK's own safe default applied, so the leak appeared precisely when a server was configured normally.

## Observable symptom
A third-party MCP server process holding every secret in the runtime, with nothing logged: the child starts normally and simply has more environment than it asked for.

## Impact
Any MCP server the owner adds, including one installed from an untrusted source, receives the WhatsApp access token, the dashboard token and the model API key. That is enough to read customer conversations and to send as the business, from a process the product does not supervise.

## Incorrect assumption
That passing a configured env object adds to a safe baseline. It replaced the SDK default with the full parent environment, so configuring one variable widened the child's access to everything.

## Root cause
Confirmed in the diff: the spawn call merged `process.env` with the server's env instead of building an allowlist. The same shape existed on the other spawn surfaces, so the fix had to cover every child the runtime starts, not only the reported transport.

## Why the architecture allowed it
Environment inheritance is the platform default and the shortest path to a working child, and no shared spawn helper existed to make the safe path the convenient one. Each call site re-decided what to pass, and most passed everything.

## Fix
A dedicated module now owns the decision, and the transport asks it:

```diff
+import { buildSpawnEnv } from '../spawn-env';
+      // #441: a stdio server is third-party code; it gets the safe baseline
+      // plus only its explicitly configured env (placeholders already
+      // resolved), never the agent's full process environment and secrets.
+      const env = buildSpawnEnv(this.env, { set: server.env });
```

`buildSpawnEnv` keeps a safe baseline (`PATH`, `HOME`, `LANG`, `TMPDIR`), drops secret-named variables that were not explicitly configured (`isSecretNamedEnvVar`), copies `set` values unchanged (MCP configuration resolves `${VAR}` placeholders via `resolveServerEnvPlaceholders` before the transport calls `buildSpawnEnv`), and lets an explicitly set or explicitly inherited name pass even when it looks secret. The same helper is applied to the other spawn surfaces.

## Verification
- `bun test --parallel tests/mcp-stdio-env.test.ts`
- The suite states the contract in its own test names: `spawn env allowlist (#441) > buildSpawnEnv passes only the safe baseline and drops secret-named vars`, `> explicitly set vars pass through, including secret-named ones, and override the baseline`, and `> explicitly inherited names pass even when secret-named; unlisted secrets do not`.
- Reproduction on the baseline: configure one variable for a stdio server and print `Object.keys(process.env).length` from the child. It matches the parent's count rather than the declared set; after the fix it matches the baseline plus the declared name.

## Prevention rule
Every child process starts from an empty environment plus an explicit allowlist; never spread `process.env` into a spawn, and never let a per-server configuration widen what the child inherits.

## Reusable lesson
A secret is only as contained as the least careful process the runtime starts. Centralise spawning so the allowlist is the only way to pass environment, because the call site that looks harmless is the one that leaks.

## Related code
- `src/spawn-env.ts` (`buildSpawnEnv`, `isSecretNamedEnvVar`)
- `src/mcp/client-manager.ts`
- `src/agent/media-service.ts`
- `src/ai/gemini-client.ts`
- `src/ai/voice-synthesizer.ts`
- `src/changelog/git-history.ts`

## Related tests
- `tests/mcp-stdio-env.test.ts`

## Status
Resolved
