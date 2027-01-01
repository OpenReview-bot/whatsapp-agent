# FL-101: A Connector Pinned to a Shopify Admin API Version That Was About to Retire

- **Origin PR:** #1089
- **Merged commit:** `9bff190`
- **Failure Class:** External Dependency / Version Drift
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/mcp/commerce/shopify.ts`

## Context
The Shopify connector reads orders and stock for the owner through the Admin API. A version is part of every Admin API URL.

## What happened
The connector called `/admin/api/2025-01`. Shopify supports an Admin API version for about a year, and 2025-01 left support in January 2026. When a version retires, Shopify does not fail the call: it serves the oldest supported version in its place, so the connector keeps working while the response shape quietly changes underneath it.

## Observable symptom
Nothing at first. Then a field the connector depends on is missing or renamed, and the owner's order reads start returning wrong or empty data with no error that names the cause.

## Impact
The owner sees stock or order numbers that are wrong rather than an error, which is the worst kind of failure for a commerce connector. There is also no way to move the version forward without a release.

## Incorrect assumption
That a pinned version is safe because it is pinned. For a versioned API that substitutes a supported version instead of rejecting a retired one, the pin buys nothing: the vendor decides what you get.

## Root cause
Confirmed: `src/mcp/commerce/shopify.ts` hard-coded `2025-01`, and no configuration let the owner choose a version.

## Why the architecture allowed it
The version lived as a literal inside the request builder. Connector configuration covers credentials and settings, so there was no place for a value the vendor changes on a calendar.

## Fix
1. `SHOPIFY_DEFAULT_API_VERSION = '2026-07'`.
2. `shopifyApiVersion(raw)` reads an optional `apiVersion` from the connector config, defaults to the constant, and accepts only `YYYY-01|04|07|10`, failing at setup with a plain message otherwise.
3. `src/mcp/connector-catalog.ts` adds the optional `apiVersion` field so the owner can move it forward without a release.

## Verification
`tests/mcp-commerce-http.test.ts` gains 10 lines covering the default and the rejection of a malformed version.

## Prevention rule
When a vendor API is versioned on a calendar, the version is configuration with a supported default, validated against the vendor's format, and never a literal in the request builder.

## Reusable lesson
A retired version that is silently substituted is more dangerous than one that is rejected, because the connector cannot tell it is talking to a different API. Pin to something supported, and leave the owner a way to move it without a release.

## Related code
- `src/mcp/commerce/shopify.ts`
- `src/mcp/connector-catalog.ts`

## Related tests
- `tests/mcp-commerce-http.test.ts`

## Status
Resolved
