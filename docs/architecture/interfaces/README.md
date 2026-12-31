# Interface listings (#1061)

The files here list the agent's public surfaces, generated from the source so that a change to one shows up in review as a plain diff:

- `cli.txt`: the CLI commands (`CLI_COMMANDS` in `src/cli.ts`).
- `http-routes.txt`: every HTTP route registered under `src/`, with the file that registers it.
- `mcp-tools.txt`: the MCP tool names, read from `../mcp-contract-inventory.json`.

After adding, removing or renaming a command, route or tool, run `bun run interfaces:write` and commit the listings with the change. For a tool, refresh the inventory with `bun --no-env-file scripts/mcp-contract-inventory.ts --write` before that, because the tool listing reads it. `tests/interface-listings.test.ts` fails when a listing is stale, and `bun run interfaces:check` prints exactly what drifted. A new CLI command also needs a line in `src/cli-help.ts`; the same test fails without one. CI runs `bun run interfaces:check` as its own step. Do not edit the `.txt` files by hand.
