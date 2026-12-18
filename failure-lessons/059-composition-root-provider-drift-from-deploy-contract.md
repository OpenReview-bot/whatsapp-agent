# Failure Lesson: FL-059: Composition Root Provider Drift From the Deploy Contract

## Context

Gemini model calls in `src/index.ts`, `src/cli.ts` and `src/mcp/cli.ts`, and the documented Docker deployment (`Dockerfile`, `docker-compose.yml`, `DEPLOYMENT.md`). Tracked as issue #241 (WA-AUDIT-01).

Additional evidence: #55 unified the duplicated funnel bootstrap into one factory after `src/index.ts` and `src/server/api.ts` each carried a copy, and #273 `b3fee3f0` resolved the Gemini credential provider from configuration after a documented Docker start reported healthy with no working model client.

## Observable symptom

A container started exactly as documented, with a valid `GEMINI_API_KEY`, reported a healthy `/health` but every model call failed with `Vertex AI authentication failed`.

## Root cause

**Confirmed**. The three entry points hard-coded `new GeminiClient({ provider: 'vertex' })`, which discards `GEMINI_API_KEY` and authenticates only by spawning `gcloud`. The slim runtime image ships no `gcloud`, while compose and the docs required the API key. `cli doctor` forced `GEMINI_PROVIDER: 'vertex'` into its probe env, so it could not see the gap either.

## Fix

1. `src/ai/provider-config.ts` resolves `GEMINI_PROVIDER` (`vertex` default, `api_key`, `auto`) once, and `createGeminiClient` is the only construction path used by the server, CLI and MCP entry points.
2. `GeminiClient` gained an `api_key` mode that never spawns `gcloud`.
3. `cli doctor` probes the resolved provider and reports invalid combinations instead of forcing Vertex.
4. The image and compose default to `GEMINI_PROVIDER=api_key`; local runs keep `vertex`.

## Prevention rule

- **Rule**: "Never hard-code a credential provider at a composition root; resolve it from configuration in one factory that the server, CLI, MCP entry point and `doctor` all share."
- **Enforcement Level**: `tests/gemini-provider-config.test.ts` fails if an entry point constructs `GeminiClient` directly or forces `GEMINI_PROVIDER`.

## Related tests

- `tests/gemini-provider-config.test.ts`

## Status

Resolved
