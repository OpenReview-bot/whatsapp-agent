/**
 * The CLI's help text, kept apart from the dispatcher so the help can be checked against
 * CLI_COMMANDS: tests/interface-listings.test.ts fails when a command has no help line (#1061).
 */
export const CLI_HELP = `
Fable Agentic WhatsApp CLI
Usage:
  bun run cli doctor [--preflight] [--strict] [--export [file|-]]
                                     Install preflight plus live readiness; exits 1 on any failure
  bun run cli templates [list|sync]  Show or refresh synced Meta template approval statuses
  bun run cli simulate "<text>"      Test Gemini moderator response from CLI
  bun run cli pair [phone]           Initiate WhatsApp companion pairing
  bun run cli events [--since <id>] [--all] [--watch [--cursor-file <path>] [--ack]]
  bun run cli chats list|search <query> [--limit N] [--show-phones]
  bun run cli messages search <query> [--chat <id>] [--limit N] [--show-phones] [--raw]
  bun run cli send <chatId> --text <msg> [--idempotency-key <key>] [--wait <seconds>]
                                     Send via the running agent's SendLedger (CLI_SEND_ENABLED=1)
  bun run cli sends lookup --idempotency-key <key>
                                     Tail the running agent's messages, receipts and connection state
  bun run cli db status              Show the schema version of each data file
  bun run cli inspect status         Counts, newest message and schema from a private copy (safe while running)
  bun run cli inspect dossier --chat <id> | --phone <number> [--show-phones]
                                     One contact's stage, facts and commitments from a private copy (audited)
  bun run cli fast-decisions [list|replay]
                                     Jev fast-decision lifecycle cards; replay seeds concordance
  bun run cli backup [--out <folder>] [--no-session]
                                     Snapshot the data directory while the agent runs
  bun run cli restore <folder>       Restore a backup into an empty data directory
  bun run cli archive [list|requeue <row-id>|requeue-job <chatId:messageId>]
                                     Webhook archive and failed inbound jobs: summary, list, or requeue one
  bun run cli migrate-check [--data-dir PATH] [--keep]
                                     Report what an upgrade would change, run on a copy of the data directory
  bun run cli upgrade [--data-dir PATH]
                                     Run the preflight, then upgrade the data directory and record it
  bun run cli rollback [--data-dir PATH] [--force]
                                     Restore the snapshot the last upgrade recorded; --force allows it after new writes
  bun run cli drills [clean-install|upgrade|rollback|crash|mode-rollback|second-owner|all] [--keep]
                                     Prove install, upgrade, rollback, crash recovery, mode rollback and second-owner refusal on throwaway data
  bun run cli migrate-account <id> --work <folder> [--apply]
                                     Plan (or with --apply, run) moving this data directory into a registered account
  bun run cli pilot-check --out <folder> [--signoff "<name>"]
                                     Run the pilot gate and write its evidence; a sign-off counts only when all pass
  bun run cli rotate-voice-key [--apply]
                                     Re-encrypt retained voice samples from WA_VOICE_SAMPLE_KEY_PREVIOUS to WA_VOICE_SAMPLE_KEY
  bun run cli rotate-store-key [--apply]
                                     Re-seal stored store API tokens from WA_STORE_CREDENTIAL_KEY_PREVIOUS to WA_STORE_CREDENTIAL_KEY
  bun run cli contact export <phone> [--out <file>]
                                     Export everything about one contact as JSON
  bun run cli contact delete <phone> --yes
                                     Erase one contact (stop the agent first)
  bun run cli contact duplicates     List possible duplicate contacts (phone variants)
  bun run cli contact merge <sourceChatId> <survivorChatId> [--yes]
                                     Preview a contact merge; --yes applies it (audited)
  bun run cli contact backfill [--apply --yes] [--batch N]
                                     Report legacy chat ids; --apply --yes canonicalizes them
  bun run cli claims backfill [--apply --yes] [--batch N]
                                     Pair historical claim-gate verdicts to sent replies
  bun run cli claims backfill-status Backfill audit ledger plus pending pairing counts
  bun run cli audit verify          Check the audit chain; prints its length and the first broken row
  bun run dev                        Start full web server + agent engine
  bun run mcp                        Start Model Context Protocol stdio server

Global flag: --json emits one structured result {ok, command, data|error} on stdout.
Exit codes: 0 ok, 2 invalid input, 3 unavailable, 4 access refused, 5 login needed,
  6 human action required, 7 wait deadline, 8 uncertain outcome (never auto-resend),
  9 terminal failure.
`;
