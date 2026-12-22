import { expect, test, type Locator, type Page } from '@playwright/test';
import { MODAL_INVENTORY } from '../modal-inventory.mjs';

// #228 slice 1 (AC-33): the behavioral half of the modal contract, plus 320px and RTL, in a real
// browser against the real application. The SSR suite proves the markup; this proves what a
// keyboard user meets: focus moves into a dialog, Tab stays inside it, Escape closes it, and focus
// goes back to the control that opened it.

type Locale = 'en' | 'ar';

const LABELS = {
  en: {
    connection: 'WhatsApp connection status',
    linkedDevice: 'Linked device',
    context: 'Context 2% context usage',
    manage: 'Manage chat data',
    disconnect: 'Disconnect',
    openMenu: 'Open menu',
    nav: ['Inbox', 'Broadcast', 'WhatsApp Status', 'Customization', 'Team', 'CRM', 'Agenda', 'Integrations', 'Settings'],
    manageHeading: 'Manage conversation data',
  },
  ar: {
    connection: 'حالة ربط واتساب',
    linkedDevice: 'إدارة الجهاز المرتبط',
    context: 'السياق 2% استهلاك السياق',
    manage: 'إدارة بيانات المحادثة',
    disconnect: 'فصل الحساب',
    openMenu: 'فتح القائمة',
    nav: ['الدردشات', 'البث الذكي', 'حالة واتساب', 'التخصيص', 'الفريق', 'CRM', 'الأجندة', 'الـ Integrations', 'الإعدادات'],
    manageHeading: 'إدارة بيانات المحادثة',
  },
} as const;

function headingOf(id: string, locale: Locale): string {
  const entry = MODAL_INVENTORY.find((modal) => modal.id === id);
  const heading = entry?.heading?.[locale];
  if (!heading) throw new Error(`the modal inventory has no ${locale} heading for ${id}`);
  return heading;
}

async function openCockpit(page: Page, locale: Locale): Promise<void> {
  await page.addInitScript((language) => window.localStorage.setItem('whatsapp-agent-language', language), locale);
  const marker = await (await page.request.get('/__cockpit_fixture')).json();
  const login = await page.request.post('/api/auth/session', { data: { token: marker.token } });
  expect(login.ok()).toBe(true);
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
  await expect(page.getByRole('banner')).toBeVisible();
}

/** Opens a dialog from the keyboard and checks the whole contract, ending with focus back on the trigger. */
async function proveModalContract(page: Page, trigger: Locator, heading: string): Promise<void> {
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: heading });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await expect(dialog.getByRole('heading', { name: heading })).toBeVisible();
  expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  // Twice round any dialog in this cockpit: focus never leaves it, forwards or backwards.
  for (const key of [...Array(12).fill('Tab'), ...Array(6).fill('Shift+Tab')]) {
    await page.keyboard.press(key);
    expect(await dialog.evaluate((element) => element.contains(document.activeElement)), `${heading}: focus left the dialog after ${key}`).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
}

for (const locale of ['en', 'ar'] as const) {
  const labels = LABELS[locale];

  test.describe(`modal contract in a real browser (${locale})`, () => {
    test.beforeEach(async ({ page }) => openCockpit(page, locale));

    test('pairing dialog from the header and from the linked-device control', async ({ page }) => {
      const heading = headingOf('pairing-modal', locale);
      await proveModalContract(page, page.getByRole('button', { name: labels.connection, exact: true }), heading);
      await proveModalContract(page, page.getByRole('button', { name: labels.linkedDevice, exact: true }), heading);
    });

    test('a nested confirmation closes alone and returns focus inside the pairing dialog', async ({ page }) => {
      await page.getByRole('button', { name: labels.connection, exact: true }).click();
      const pairing = page.getByRole('dialog', { name: headingOf('pairing-modal', locale) });
      const disconnect = pairing.getByRole('button', { name: labels.disconnect, exact: true });
      await disconnect.focus();
      await page.keyboard.press('Enter');
      const confirm = page.getByRole('dialog').filter({ hasNot: page.getByRole('heading', { name: headingOf('pairing-modal', locale) }) });
      await expect(confirm).toBeVisible();
      expect(await confirm.evaluate((element) => element.contains(document.activeElement))).toBe(true);
      await page.keyboard.press('Escape');
      await expect(confirm).toBeHidden();
      await expect(pairing).toBeVisible();
      await expect(disconnect).toBeFocused();
    });

    test('context and memory dialog from the chat thread', async ({ page }) => {
      await proveModalContract(page, page.getByRole('button', { name: labels.context, exact: true }), headingOf('context-compression-modal', locale));
    });

    test('manage-conversation dialog from the chat thread', async ({ page }) => {
      await proveModalContract(page, page.getByRole('button', { name: labels.manage, exact: true }), labels.manageHeading);
    });
  });

  test.describe(`layout and direction (${locale})`, () => {
    test('the primary navigation sits on the reading-start side', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openCockpit(page, locale);
      const box = await page.getByRole('complementary').first().boundingBox();
      expect(box).not.toBeNull();
      const centre = (box?.x ?? 0) + (box?.width ?? 0) / 2;
      if (locale === 'ar') expect(centre).toBeGreaterThan(640);
      else expect(centre).toBeLessThan(640);
    });

    test('every surface fits a 320px screen with no sideways scrolling', async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 720 });
      await openCockpit(page, locale);
      for (const item of labels.nav) {
        await page.getByRole('button', { name: labels.openMenu, exact: true }).click();
        await page.getByRole('navigation').getByRole('button', { name: item }).or(page.getByRole('button', { name: item, exact: true })).first().click();
        await page.waitForLoadState('networkidle');
        const [scrollWidth, innerWidth] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
        expect(scrollWidth, `${item} scrolls sideways at 320px`).toBeLessThanOrEqual(innerWidth);
      }
    });
  });
}
