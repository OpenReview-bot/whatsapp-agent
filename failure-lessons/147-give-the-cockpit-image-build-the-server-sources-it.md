# FL-147: give the cockpit image build the server sources it imports

- **Origin PR:** #1189
- **Merged commit:** `6d6b29749b7cae90b337befe7e2e3647ad77e560`

## Context
Identified in PR #1189 (https://github.com/imMamdouhaboammar/whatsapp-agent/pull/1189). Primary domain: build and release.
Affected files: `Dockerfile`, `docs/IMPLEMENTATION_STATUS.md`, `tests/docker-ui-shared-sources.test.ts`.

## What happened
Before: the v1.13.0 release was created, but its Docker image was never published. The GHCR job failed at `bun run build` in the `ui-builder` stage with 25 TypeScript errors: the cockpit imports the poll, flow and location message shapes from `../src`, and that stage copied only `src/domain/interactive-message.ts`.

After: the `ui-builder` stage copies `src/`, so the cockpit builds inside the image the same way it builds in the repo. Only files that `ui/src` imports are compiled. A new test fails when `ui/src` imports a `src/` path that the stage does not copy.

How: reproduced the stage outside Docker (only `ui/` and the copied sources, fresh `bun install`): 25 errors with the old copy line, a clean build with `src/`. The test fails on the old Dockerfile and passes on the new one.


## Observable symptom
The v1.13.0 GitHub release and tag were created, but the `Build & Push Docker Image to GHCR` job failed at `bun run build` in the `ui-builder` stage with 25 TypeScript errors (`TS2307: Cannot find module '../../../src/domain/poll-message'`, `meta-flow`, `location-contact-message`, then `TS7006` implicit-any errors that follow from the missing types).

## Impact
No image was published for v1.13.0, so operators who deploy from GHCR could not pull it. The source release itself was unaffected.

## Incorrect assumption
That the cockpit needed one shared server file (`src/domain/interactive-message.ts`), so copying that single file into the `ui-builder` stage was enough.

## Root cause
Later UI work imported more shared shapes from `../src` (`src/domain/poll-message.ts`, `meta-flow.ts`, `location-contact-message.ts`, which pull in `live-location-message.ts`, `payload-validator.ts` and `src/crm/phone.ts`). The `Dockerfile` kept its one-file `COPY`, so those imports did not resolve inside the image.

## Why the architecture allowed it
No PR check builds the Docker image; it is built only by the release workflow after a release is created. The repo build, which sees the whole tree, kept passing.

## Fix
PR #1189 changed: `Dockerfile`, `docs/IMPLEMENTATION_STATUS.md`, `tests/docker-ui-shared-sources.test.ts`.
The `ui-builder` stage now copies `src/` beside `ui/`; only what `ui/src` imports is compiled. The new test fails when `ui/src` imports a `src/` path that the stage does not copy.

## Verification
- `tests/docker-ui-shared-sources.test.ts`

## Prevention rule
Every `src/` path imported from `ui/src` must be covered by a `COPY` in the `ui-builder` stage; `tests/docker-ui-shared-sources.test.ts` enforces it.

## Reusable lesson
A build that runs only at release time needs a cheap stand-in check on every PR, or it fails first on the day of the release. Reproduce a Docker stage outside Docker by copying only what the stage copies and running its command.

## Related code
- `Dockerfile`
- `docs/IMPLEMENTATION_STATUS.md`
- `tests/docker-ui-shared-sources.test.ts`

## Related tests
- `tests/docker-ui-shared-sources.test.ts`

## Status
Confirmed root cause: reproduced with only `ui/` and the copied sources (25 errors with the old copy, a clean build with `src/`).
