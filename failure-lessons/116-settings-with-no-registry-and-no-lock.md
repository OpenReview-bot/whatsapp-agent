# FL-116: Settings Declared With No Way to Read Them, Bound Them or Lock Them

- **Origin PR:** #1010
- **Merged commit:** `2ea12ac`
- **Failure Class:** Configuration / Unbounded Values
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/server/settings-registry-routes.ts`

## Context
The settings registry (#1004) declared the SLA settings with types and bounds, but nothing served them. An install had no way to fix a value the business owner cannot change.

## What happened
Declared settings had no read surface, so a settings screen could not be drawn from them, and no write surface, so an install-level value could not be pinned at all. Where a value was written by hand, nothing checked it against the declaration's bounds, and nothing recorded where a value came from.

## Observable symptom
A setting that exists in code, is documented, and cannot be seen or changed; or one changed by hand to a value outside its declared bounds with no trace.

## Impact
Without a lock, an owner-facing value can be overwritten by whoever has access to the install; without a source, nobody can tell a default from a deliberate choice when a number looks wrong.

## Incorrect assumption
That declaring a setting is the same as governing it. A declaration with no read path, no write path and no lock is documentation, and the running value can differ from it.

## Root cause
Confirmed by the shape of the fix: the registry needed a GET that reports each setting's type, bounds, unit, group, labels, current value, source (`default`, `install` or `business`), lock state and writability, and a PUT that checks bounds and the install lock before writing through a per-group adapter.

## Why the architecture allowed it
Settings were stored per feature group with no shared layer between the declaration and the stores, so nothing could enforce a bound or answer where a value came from.

## Fix
1. `GET /api/settings/registry` lists every declared setting with its metadata, current value, source, lock state and writability, so a screen can be drawn from it alone.
2. `PUT /api/settings/registry/:key` writes through the group's own store via an adapter, checked against the same bounds and the install lock, and records a setting change.
3. `src/domain/settings-install-layer.ts` holds the install lock; `src/server/settings-registry-wiring.ts` connects the groups.

## Verification
`tests/settings-registry-routes.test.ts` (new, 84 lines) covers the listing, the bound rejection and the install lock.

## Prevention rule
Every declared setting has one read surface that reports its value and source, one write surface that enforces its bounds, and a lock that decides who may change it.

## Reusable lesson
A configuration value with no enforced bounds and no record of its source is a number nobody can defend later. Declaring a setting is the cheap half; the lock and the provenance are what make it governable.

## Related code
- `src/server/settings-registry-routes.ts`
- `src/server/settings-registry-wiring.ts`
- `src/domain/settings-install-layer.ts`
- `src/server/conversation-sla-routes.ts`

## Related tests
- `tests/settings-registry-routes.test.ts`

## Status
Resolved
