import { defineConfig, devices } from '@playwright/test';

// #228 slice 1: the cockpit browser suite. It drives the real application (scripts/qa/cockpit-fixture.ts:
// a throwaway data directory and a synthetic WhatsApp socket) in Chromium. Build the UI first.
const port = Number(process.env.COCKPIT_FIXTURE_PORT ?? '41731');
// A local run can point at an installed Chromium; CI uses the browser `playwright install` fetched.
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;

export default defineConfig({
  testDir: './tests/browser',
  testMatch: '**/*.browser.ts',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  timeout: 30_000,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
    launchOptions: executablePath ? { executablePath, args: ['--no-sandbox'] } : {},
  },
  webServer: {
    command: 'bun run scripts/qa/cockpit-fixture.ts',
    cwd: '..',
    url: `http://127.0.0.1:${port}/__cockpit_fixture`,
    env: { COCKPIT_FIXTURE_PORT: String(port) },
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
