# Security lab

Disposable pentest lab for whatsapp-agent. Boots a lab instance with dummy
credentials and synthetic data, seeds CRM surface, and runs
[Shannon](https://github.com/KeygraphHQ/shannon) (white-box AI pentester)
against it in GitHub Actions. Proven findings become issues and fixes;
re-running the lab verifies the fixes hold.

## Run it

1. Add the `SHANNON_AI_API_KEY` Actions secret (Anthropic API key; Shannon
   is BYOK and never proxies model traffic). Complete Anthropic's
   cyber-safeguards clearance for legitimate security testing first, or the
   provider may interrupt the scan mid-run.
2. Dispatch the **Security Lab (Shannon pentest)** workflow
   (`.github/workflows/security-lab.yml`) from the `security-lab` branch.
3. Download the `shannon-pentest-<run>` artifact: PDF/Markdown/SARIF reports
   plus the lab log.

## Pieces

- `lab-boot.sh` — boots the lab instance (dummy Meta/Gemini credentials
  constructed dynamically, loopback data dir, owner token enforced).
- `seed.ts` — seeds contacts (including phone-format variants), a tag, a
  keyword automation, a webhook endpoint, and an API key through the real
  API.
- `shannon-config.yaml` — authenticated scan config: owner-token login,
  rules of engagement (lab host only, throttled, login attempts capped),
  focus on `/api`, `/webhooks/meta`, webhook URL handling, and the session
  endpoint. The token placeholder is rendered at run time from
  `.lab-token` (gitignored).

## Scope and honesty notes

- Shannon covers injection, XSS, SSRF, broken authentication and broken
  authorization with exploit-backed proofs. It does not cover
  prompt-injection through inbound WhatsApp messages; that surface needs
  custom red-team objectives (planned as a second phase).
- The lab runs with a dummy Gemini key, so model-backed coordinator paths
  fail closed during the scan; API/auth/webhook/SSRF surfaces are fully
  live. A live-model pass needs a real key in the lab env.
- Local proof (2026-12-16): lab boots (owner auth enforced, 401 without
  token), seed creates contacts/tag/automation/webhook/API key through the
  real API.
