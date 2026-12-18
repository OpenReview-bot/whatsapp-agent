# FL-076: Child Process Environment Inheritance

## Context
Every spawn surface in the runtime: MCP stdio transports in `src/mcp/client-manager.ts`, media conversion in `src/agent/media-service.ts`, model calls in `src/ai/gemini-client.ts`, voice synthesis in `src/ai/voice-synthesizer.ts`, and changelog history reads in `src/changelog/git-history.ts`. Mined from closed PR #449 (refs #441, white-box security audit).

## What happened
`createTransport` in `src/mcp/client-manager.ts` spread all of `process.env` into the stdio child whenever a server configured any `env` vars. A probe stdio server received 59 variables, including `GEMINI_API_KEY`, `META_CLOUD_ACCESS_TOKEN` and `AGENT_DASHBOARD_TOKEN`, none of which it was configured with. With no `server.env` at all the SDK's own safe default applied, so the leak only appeared once a server declared one variable, which is the normal configuration.

## Observable symptom
A third-party MCP server process holding every secret in the runtime. Nothing logged it: the child starts normally and simply has more environment than it asked for.

## Impact
Any MCP server the owner adds, including one installed from an untrusted source, receives the WhatsApp access token, the dashboard token and the model API key, which is enough to read customer conversations and send as the business.

## Incorrect assumption
That passing a configured env object adds to a safe baseline. It replaced the SDK default with the full parent environment, so configuring one variable widened the child's access to everything.

## Root cause
Confirmed: the spawn call passed `{...process.env, ...server.env}` instead of an allowlist. The same pattern existed on the other spawn surfaces, so the fix had to cover every child the runtime starts, not only the reported transport.

## Why the architecture allowed it
Environment inheritance is the platform default and the easiest way to make a child work, and no shared spawn helper existed to make the safe path the short one. Each call site therefore re-decided what to pass, and most passed everything.

## Fix
1. MCP stdio children receive an explicit allowlist: `PATH`, `HOME`, `LANG`, `TMPDIR` and the variables the server itself declares. Nothing else is forwarded.
2. The same allowlist is applied to the other child spawns (media conversion, voice synthesis, git history), so no spawn surface inherits the runtime environment.
3. A regression test runs a probe stdio server and asserts the exact variable set it receives.

## Verification
- `bun test --parallel tests/mcp-stdio-env.test.ts`
- The probe server's environment is enumerated and asserted: the 59 inherited variables are gone and the declared ones are present.
- Reproduction on the baseline: configure one variable for a stdio server and print `Object.keys(process.env).length` from the child; it matches the parent's count rather than the declared set.

## Prevention rule
Every child process starts from an empty environment plus an explicit allowlist; never spread `process.env` into a spawn, and never let a per-server configuration widen what the child inherits.

## Reusable lesson
A secret is only as contained as the least careful process the runtime starts. Centralise spawning so that the allowlist is the only way to pass environment, because the call site that looks harmless is the one that leaks.

## Related code
- `src/mcp/client-manager.ts`
- `src/agent/media-service.ts`
- `src/ai/gemini-client.ts`
- `src/ai/voice-synthesizer.ts`
- `src/changelog/git-history.ts`

## Related tests
- `tests/mcp-stdio-env.test.ts`

## Status
Resolved
