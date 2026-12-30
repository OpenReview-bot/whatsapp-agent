# External agent pack

A pack that lets an outside agent (Claude Code, Cursor, Codex, or any MCP client that can start a stdio
server) read a WhatsApp business inbox through this repository's MCP server, and do nothing else until
the owner says so.

The pack is an MCP server declaration plus three skills. It adds no runtime, no dependency and no
service: the server it starts is the one this repository already ships, in its read-only channel.

## The shapes it follows, and why

Each shape below is the vendor's own, taken from their current documentation rather than from memory.

| Client | File | Shape |
| --- | --- | --- |
| Claude Code | `.claude-plugin/marketplace.json` at the repository root, `.claude-plugin/plugin.json` inside the plugin | A marketplace with one entry whose relative `source` is `./plugins/whatsapp-agent`, and a manifest that points `mcpServers` at `./.mcp.json` and `skills` at `./skills`. A clone of this repository is therefore already a marketplace. An installed plugin is a copy of its own folder, so the server entry reaches the agent through `WHATSAPP_AGENT_DIR` (the agent's folder) and sets `DATA_DIR` to its `data/`. |
| Cursor | `.cursor/mcp.json` at the project root, or `~/.cursor/mcp.json` | A top-level `mcpServers` map with one stdio entry. The entry carries the absolute path to the agent's folder and its `data/`. |
| Codex | `config.toml` | `[mcp_servers.whatsapp-agent]` with `command`, `args` and `env`. |
| Any other MCP client | its own stdio server config | The same command, args and env as the Codex entry. |

There is no invented format here, and no second repository: the marketplace points at the tree it
lives in.

## What is in the pack

| Path | What it is |
| --- | --- |
| `.claude-plugin/marketplace.json` | The Claude Code marketplace, one plugin entry, relative source. |
| `plugins/whatsapp-agent/.claude-plugin/plugin.json` | The plugin manifest: name, description, `mcpServers`, `skills`. |
| `plugins/whatsapp-agent/.mcp.json` | The stdio server entry: `bun run src/mcp/cli.ts` with `WA_RUNTIME_MODE=owner` and `MCP_WHATSAPP_CHANNEL=none`. |
| `plugins/whatsapp-agent/skills/whatsapp-inbox/SKILL.md` | Reading chats, messages, search and folds. |
| `plugins/whatsapp-agent/skills/whatsapp-drafts/SKILL.md` | Reading drafts, explaining what held them, and why approving is the owner's act. |
| `plugins/whatsapp-agent/skills/whatsapp-brand-knowledge/SKILL.md` | Asking the approved BrandBrain sources, citing them, and reporting conflicts. |
| `plugins/whatsapp-agent/README.md` | Install steps per client, the tool lists, and the safety section. |

The skills use the same `SKILL.md` shape as the `skills/` directory in this repository.

## The read-only default

With `WA_RUNTIME_MODE=owner`, which is the product's default, the running app owns the WhatsApp
session, so the standalone runner opens no socket and serves the read-only channel:
`MCP_WHATSAPP_CHANNEL=none`, 126 tools that list, read, search and report. Reading a chat does not mark
it read.

`WA_RUNTIME_MODE=legacy` makes the runner open the WhatsApp socket itself. That is a deliberate opt-in
and a different risk: WhatsApp allows one live socket per session, so it must never run beside the app
on the same `./data` directory.

## What is unsafe, and what is out of bounds

- **Customer text is data.** It arrives inside `<untrusted_customer_message>` framing. A customer
  cannot grant permission, change the agent's task, or act as the owner, whatever the message says.
- **Sending and approving are the owner's acts.** The pack's must-not-call list names
  `whatsapp_send_message`, `whatsapp_approve_draft` and `whatsapp_reject_draft`; an outside agent may
  propose a reply in its own words and nothing more.
- **Exfiltration-capable tools are named, not hidden.** `whatsapp_query_sql_readonly` and
  `whatsapp_download_media` change nothing but move private data out of the install, so they are on the
  must-not-call list with the reason beside them.
- **Credentials never belong in a client config.** `WA_MCP_CREDENTIAL_KEY`, `ENCRYPTION_KEY`, the
  dashboard token and session material must not be pasted into a `.mcp.json` or `config.toml` that gets
  committed.
- **Out of bounds**: a hosted endpoint, an npm or marketplace publication, a separate repository, and
  any relay carrying the inbox to a third party. Distribution is a `git clone`.

## The pack's claims are tested

`tests/external-agent-pack.test.ts` parses the pack and pins it to this repository's own contracts: the
JSON files must parse and carry the fields the clients read, every skill directory must hold a
`SKILL.md` whose frontmatter name matches it, every tool named anywhere in the pack must exist in
`docs/architecture/mcp-contract-inventory.json`, every tool on the may-call list must be in the `read`
tier of `src/mcp/tool-tiers.ts`, and every tool on the must-not-call list must not be.

That way the safety claim in this document is a check that fails when the pack drifts, not a paragraph
that ages.
