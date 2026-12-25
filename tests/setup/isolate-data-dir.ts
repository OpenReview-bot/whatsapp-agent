import { afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// WA-AUDIT-14 (#255): `resolveDataDir()` falls back to ./data, the same folder the
// server uses for WhatsApp credentials and SQLite state. Point DATA_DIR at a fresh
// temp folder for the whole test run so no default path can reach the real one.
const isolatedDataDir = mkdtempSync(join(tmpdir(), 'wa-test-data-'));
process.env.DATA_DIR = isolatedDataDir;
process.env.WA_TEST_DATA_ROOT = isolatedDataDir;

// Bun loads the developer's .env into every test process. Owner tokens there turn the
// suite's open-local API calls into 401s, and a real model key could reach the network.
// Tests that need any of these set them explicitly, as they do in CI where no .env exists.
const stripGemini = process.env.LIVE_PROVIDER_TESTS !== '1';
for (const name of [
  'AGENT_DASHBOARD_TOKEN',
  'AGENT_CAPABILITIES_OWNER_TOKEN',
  'AGENT_CAPABILITY_TOKEN',
  'AGENT_ALLOWED_ORIGINS',
  'AGENT_ALLOWED_HOSTS',
  'AGENT_TRUSTED_PROXY',
  'AGENT_LOCAL_OWNER',
  ...(stripGemini ? ['GEMINI_API_KEY', 'GEMINI_PROVIDER', 'GEMINI_MODEL', 'GEMINI_FALLBACK_MODELS'] : []),
]) delete process.env[name];

// A hook registered in a preload file runs once, after every test file has finished.
afterAll(() => {
  rmSync(isolatedDataDir, { recursive: true, force: true });
});
