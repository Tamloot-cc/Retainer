import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';
import { checkPhone, chooseKeyLanguage } from './localization-helpers.js';

for (const width of [1440, 320]) {
  test.describe(`conversation localization at ${width}px`, () => {
    test.use({
      initialView: 'off',
      locale: 'en-GB',
      agentFixture: true,
      viewport: { width, height: 850 },
      hasTouch: width === 320,
      isMobile: width === 320,
    });

    test('switches populated activity, event and chat presentation without changing the draft', async ({
      page,
      retainer: r,
    }, info) => {
      const title = 'דנה Levi · Acme Q4';
      const person = (
        await r.request('/objects/person/records', { values: { name: title } }, r.keys.user)
      ).record;
      const event = await r.request(
        '/events',
        {
          type: 'conversation',
          channel: 'zoom',
          // Keep a named occurrence date distinct from the arrival day used by Activity.
          occurredAt: new Date(Date.now() - 86_400_000).toISOString(),
          title,
          summary: 'Discussed next steps · תיאום המשך',
          participants: [{ recordId: person.id }],
        },
        r.keys.user,
      );
      await signIn(page, r.url, r.keys.user);
      await page.goto(`${r.url}/app/activity`);
      const take = async (name: string) => {
        // Close any focus-triggered tooltip left by the mobile drawer before capturing.
        await page.evaluate('document.activeElement?.blur()');
        await page.mouse.move(width - 2, 849);
        expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(
          width,
        );
        const path = info.outputPath(`${name}-${width}.png`);
        await page.screenshot({ path });
        await info.attach(name, { path, contentType: 'image/png' });
      };
      await expect(page.getByRole('searchbox', { name: 'Search activity' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
      await expect(page.getByRole('article').filter({ hasText: title }).first()).toBeVisible();
      await take('activity-en');
      if (width === 320) await page.getByRole('button', { name: 'Open navigation' }).tap();
      await chooseKeyLanguage(page, 'he');
      if (width === 320) {
        await page.keyboard.press('Escape');
        await expect(page.getByRole('button', { name: 'פתיחת הניווט' })).toBeFocused();
      }
      await expect(page.getByRole('searchbox', { name: 'חיפוש פעילות' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'היום', exact: true })).toBeVisible();
      await expect(page.getByRole('article').filter({ hasText: title }).first()).toBeVisible();
      await take('activity-he');
      for (const locale of ['he', 'en'] as const) {
        await page.goto(`${r.url}/app/e/${event.id}`);
        if (locale === 'en') {
          if (width === 320) await page.getByRole('button', { name: 'פתיחת הניווט' }).tap();
          await chooseKeyLanguage(page, 'en');
          if (width === 320) await page.keyboard.press('Escape');
        }
        await expect(page.getByRole('heading', { name: title })).toBeVisible();
        await expect(page.getByRole('link', { name: title, exact: true }).last()).toBeVisible();
        await expect(
          page.getByText(locale === 'he' ? 'סיכום' : 'Summary', { exact: true }).first(),
        ).toBeVisible();
        await take(`event-${locale}`);
      }
      await page.goto(`${r.url}/app/chat`);
      const draft = page.getByRole('textbox', { name: 'Message' });
      await draft.fill(title);
      await expect(page.getByText('No chats yet', { exact: true })).toBeVisible();
      await take('chat-en');
      if (width === 320) await page.getByRole('button', { name: 'Open navigation' }).tap();
      await chooseKeyLanguage(page, 'he');
      if (width === 320) await page.keyboard.press('Escape');
      await expect(page.getByRole('textbox', { name: 'הודעה' })).toHaveValue(title);
      await expect(page.getByRole('button', { name: 'שליחה' })).toBeEnabled();
      await expect(page.getByText('עדיין אין צ׳אטים', { exact: true })).toBeVisible();
      await take('chat-he');
      // The Hebrew placeholder follows the page; typed text sets its own direction.
      const message = page.getByRole('textbox', { name: 'הודעה' });
      await message.fill('');
      await expect(message).toHaveCSS('direction', 'rtl');
      await take('chat-he-empty');
      await message.fill('Hello');
      await expect(message).toHaveCSS('direction', 'ltr');
    });
  });
}

test('public call failure follows the browser language', async ({ browser, retainer: r }, info) => {
  for (const locale of ['en-GB', 'he-IL']) {
    const context = await browser.newContext({ locale, viewport: { width: 1440, height: 850 } });
    try {
      const page = await context.newPage();
      const he = locale === 'he-IL';
      await page.goto(`${r.url}/app/call/nonexistentline12345`);
      await expect(page.getByRole('alert')).toContainText(
        he ? 'הקישור הזה אינו זמין.' : 'This link is not available.',
      );
      await expect(page.locator('html')).toHaveAttribute('dir', he ? 'rtl' : 'ltr');
      const path = info.outputPath(`public-call-${locale}.png`);
      await page.screenshot({ path });
      await info.attach(`public-call-${locale}`, { path, contentType: 'image/png' });
      await checkPhone(page, info, `public-call-${locale}`);
    } finally {
      await context.close();
    }
  }
});
