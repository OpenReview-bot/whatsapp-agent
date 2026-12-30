import { expect, test, type Page } from '@playwright/test';

// #228 slice 2 (AC-33): permission, error and stale states in a real browser, plus the Integrations
// surface (#221 to #224) from the keyboard. Owner access is the one permission tier the cockpit has
// (AGENTS.md: unified owner session), so "permission denied" here means the access gate.

const ACCOUNT_A = 'acct_00000000-0000-4000-8000-00000000000a';
const ACCOUNT_B = 'acct_00000000-0000-4000-8000-00000000000b';

const GATE = { region: 'Access your workspace', token: 'Access token', denied: 'That access token did not work' } as const;

async function fixtureToken(page: Page): Promise<string> {
  const marker = await (await page.request.get('/__cockpit_fixture')).json();
  return marker.token;
}

async function signIn(page: Page): Promise<void> {
  const login = await page.request.post('/api/auth/session', { data: { token: await fixtureToken(page) } });
  expect(login.ok()).toBe(true);
}

test.describe('owner access gate', () => {
  test('a visitor without the owner session sees only the gate, a wrong token is announced, the right one opens the cockpit', async ({ page }) => {
    await page.goto('/');
    const gate = page.getByRole('region', { name: GATE.region });
    await expect(gate).toBeVisible();
    await expect(page.getByRole('banner')).toHaveCount(0);
    // Nothing from the workspace is fetched for a visitor: chats stay behind the session.
    const chats = await page.request.get('/api/chats');
    expect(chats.status()).toBe(401);

    const token = page.getByRole('textbox', { name: GATE.token });
    await expect(gate.getByRole('button', { name: 'Continue' })).toBeDisabled();
    await token.fill('not-the-token');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alert')).toContainText(GATE.denied);
    await expect(token).toBeFocused();
    await expect(token).toHaveAttribute('aria-invalid', 'true');

    await token.fill(await fixtureToken(page));
    await page.keyboard.press('Enter');
    await expect(page.getByRole('banner')).toBeVisible();
    await expect(gate).toHaveCount(0);
  });
});

test.describe('error and stale states', () => {
  test.beforeEach(async ({ page }) => signIn(page));

  test('a failed load shows a message with a Retry that works from the keyboard', async ({ page }) => {
    await page.route('**/api/chats**', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"unavailable"}' }));
    await page.goto('/');
    const problem = page.getByRole('status').filter({ hasText: 'Could not load data from the server.' });
    await expect(problem).toBeVisible();
    await page.unroute('**/api/chats**');
    await page.getByRole('button', { name: 'Retry', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(problem).toBeHidden();
    await expect(page.getByRole('region', { name: 'Chat list' }).getByRole('button', { name: /Nour Customer/ })).toBeVisible();
  });

  test('when the account behind the page changes, the page drops its state and reloads', async ({ page }) => {
    let account = ACCOUNT_A;
    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: { id: account } }) }));
    await page.goto('/');
    await expect(page.getByRole('banner')).toBeVisible();
    await page.evaluate(() => window.sessionStorage.setItem('stale-marker', 'from account A'));
    account = ACCOUNT_B;
    const reloaded = page.waitForEvent('load');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await reloaded;
    expect(await page.evaluate(() => window.sessionStorage.getItem('stale-marker'))).toBeNull();
  });

  test('a runtime with no registered account never reloads the page', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('banner')).toBeVisible();
    let navigations = 0;
    page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) navigations += 1; });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForTimeout(500);
    expect(navigations).toBe(0);
  });
});

test.describe('features this install does not run', () => {
  test.beforeEach(async ({ page }) => signIn(page));

  test('the Agenda says it is not turned on instead of showing a raw API error', async ({ page }) => {
    // The fixture runs the CORE_MINIMAL profile, which mounts no /api/agenda routes.
    await page.goto('/');
    await page.getByRole('button', { name: 'Agenda', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'The agenda is not turned on in this setup' })).toBeVisible();
    await expect(page.getByText('API endpoint not found')).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
  });
});

test.describe('Integrations surface from the keyboard', () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await page.goto('/');
    await page.getByRole('button', { name: 'Integrations', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Integrations', level: 1 })).toBeVisible();
    await page.getByRole('tab', { name: 'HTTP Manifests' }).click();
  });

  test('the import panel opens and closes from the keyboard and says it reaches no network', async ({ page }) => {
    const toggle = page.getByRole('button', { name: 'Import a new draft' });
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const panel = page.getByRole('region', { name: 'Import a new draft' });
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('Importing reaches no network and runs nothing.');
    await page.keyboard.press('Tab');
    expect(await panel.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  test('an incomplete draft is refused with a message and nothing is imported', async ({ page }) => {
    await page.getByRole('button', { name: 'Import a new draft' }).click();
    const panel = page.getByRole('region', { name: 'Import a new draft' });
    await panel.getByRole('button', { name: 'Import the draft' }).click();
    await expect(page.getByRole('alert').first()).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Drafts' })).toContainText('No drafts yet.');
  });
});
