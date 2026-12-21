import { randomUUID } from 'node:crypto';
import { expect, test } from './fixtures.js';
import { refreshVisiblePage, signIn } from './helpers.js';
import { chooseKeyLanguage, isolatedName } from './localization-helpers.js';

test.use({
  locale: 'en-US',
  fileStorage: true,
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
  permissions: ['microphone'],
});

test('key language switches in place with a busy recording, mixed title and portaled controls', async ({
  page,
  context,
  retainer: r,
}, info) => {
  await r.request('/recordings/settings', { enabled: true }, r.keys.user, 'PUT');
  const title = 'דנה Levi · Acme Q4';
  const { recording } = await r.request(
    '/recordings',
    {
      clientRecordingId: randomUUID(),
      title,
      source: 'web',
      mediaType: 'audio/webm;codecs=opus',
      startedAt: new Date().toISOString(),
    },
    r.keys.user,
  );
  await signIn(page, r.url, r.keys.user);
  await chooseKeyLanguage(page, 'en');
  expect(await page.evaluate("localStorage.getItem('retainer:key:ui-language')")).toBe('en');
  const bootUrl = page.url();
  await page.getByRole('button', { name: 'Record', exact: true }).click();
  const english = page.getByRole('dialog', { name: 'Record' });
  await expect(english.getByRole('list', { name: 'Recordings' })).toBeVisible();
  await expect(
    english.getByRole('button', { name: `Finish now: ${isolatedName(title)}`, exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');

  // An actual capture stays live while a locale preference is changed.
  await page.getByRole('button', { name: 'Record', exact: true }).click();
  await english.getByRole('button', { name: 'Start recording' }).click();
  await expect(english.getByLabel('Recording time')).toBeVisible();
  await page.screenshot({ path: info.outputPath('recordings-en-desktop.png') });
  await info.attach('recordings-en-desktop', {
    path: info.outputPath('recordings-en-desktop.png'),
    contentType: 'image/png',
  });
  await page.keyboard.press('Escape');
  await chooseKeyLanguage(page, 'he');
  expect(page.url()).toBe(bootUrl);
  await page.getByRole('button', { name: 'הקלטה', exact: true }).click();
  const hebrew = page.getByRole('dialog', { name: 'הקלטה' });
  await expect(hebrew.getByLabel('משך ההקלטה')).toBeVisible();
  await expect(
    hebrew.getByRole('button', { name: `סיום כעת: ${isolatedName(title)}`, exact: true }),
  ).toBeVisible();
  await expect(hebrew).toHaveCSS('direction', 'rtl');
  await page.screenshot({ path: info.outputPath('recordings-he-desktop.png') });
  await info.attach('recordings-he-desktop', {
    path: info.outputPath('recordings-he-desktop.png'),
    contentType: 'image/png',
  });
  await hebrew.getByRole('button', { name: 'עצירת הקלטה' }).click();

  await page.route(/\/v1\/recordings\?(?!.*outstanding=true)/, (route) => route.abort());
  await refreshVisiblePage(page);
  await expect(hebrew.getByText('לא ניתן לרענן את ההקלטות')).toBeVisible();
  await page.unroute(/\/v1\/recordings\?(?!.*outstanding=true)/);
  await hebrew.getByRole('button', { name: 'ניסיון נוסף', exact: true }).click();
  await expect(hebrew.getByText('לא ניתן לרענן את ההקלטות')).toHaveCount(0);

  // Verify that an action receives the same opaque recording ID.
  const discard = page.waitForRequest(
    (request) =>
      request.url().endsWith(`/recordings/${recording.id}`) && request.method() === 'DELETE',
  );
  await hebrew.getByRole('button', { name: `מחיקה: ${isolatedName(title)}`, exact: true }).click();
  await discard;
  await expect(hebrew.getByText(title, { exact: true })).toHaveCount(0);

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'he');
  await page.getByRole('button', { name: /^חשבון: / }).click();
  await page.getByRole('menuitem', { name: 'התנתקות' }).click();
  await expect(page.getByLabel('Personal API key')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('storage denial still allows the language selector', async ({
  page,
  context,
  retainer: r,
}) => {
  await context.addInitScript(() => {
    const original = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key === 'retainer:key:ui-language') throw new DOMException('denied', 'SecurityError');
      return original.call(this, key);
    };
  });
  await signIn(page, r.url, r.keys.user);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.getByRole('button', { name: /^Account: / }).click();
  await expect(page.getByRole('menuitemradio', { name: 'עברית' })).toBeVisible();
});

test('key-mode language changes for the visit when writing storage is denied', async ({
  page,
  context,
  retainer: r,
}) => {
  await context.addInitScript(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'retainer:key:ui-language') throw new DOMException('denied', 'SecurityError');
      return original.call(this, key, value);
    };
  });
  await signIn(page, r.url, r.keys.user);
  await chooseKeyLanguage(page, 'he');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test.describe('phone', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 700 } });

  test('shows the same recording and actions in both directions without overflowing', async ({
    page,
    context,
    retainer: r,
  }, info) => {
    await r.request('/recordings/settings', { enabled: true }, r.keys.user, 'PUT');
    const title = 'דנה Levi · Acme Q4';
    await r.request(
      '/recordings',
      {
        clientRecordingId: randomUUID(),
        title,
        source: 'web',
        mediaType: 'audio/webm;codecs=opus',
        startedAt: new Date().toISOString(),
      },
      r.keys.user,
    );
    await signIn(page, r.url, r.keys.user);
    for (const locale of ['en', 'he'] as const) {
      await page.getByRole('button', { name: 'Open navigation' }).tap();
      if (locale === 'he') await chooseKeyLanguage(page, locale);
      const record = page.getByRole('button', {
        name: locale === 'en' ? 'Record' : 'הקלטה',
        exact: true,
      });
      await record.tap();
      const panel = page.getByRole('dialog', { name: locale === 'en' ? 'Record' : 'הקלטה' });
      const action = panel.getByRole('button', {
        name: `${locale === 'en' ? 'Finish now' : 'סיום כעת'}: ${isolatedName(title)}`,
        exact: true,
      });
      await expect(action).toBeVisible();
      await action.scrollIntoViewIfNeeded();
      await expect(action).toBeInViewport();
      const discard = panel.getByRole('button', {
        name: `${locale === 'en' ? 'Discard' : 'מחיקה'}: ${isolatedName(title)}`,
        exact: true,
      });
      await discard.scrollIntoViewIfNeeded();
      await expect(discard).toBeInViewport();
      const bounds = await panel.boundingBox();
      expect(bounds?.x).toBeGreaterThanOrEqual(0);
      expect((bounds?.x ?? 0) + (bounds?.width ?? 0)).toBeLessThanOrEqual(320.5);
      expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(320);
      const path = info.outputPath(`recordings-${locale}-phone.png`);
      await page.screenshot({ path });
      await info.attach(`recordings-${locale}-phone`, { path, contentType: 'image/png' });
      await page.keyboard.press('Escape');
      await expect(record).toBeFocused();
      await page.keyboard.press('Escape');
    }
  });
});

test('loads the Hebrew catalog on first selection and reuses it without remounting the shell', async ({
  page,
  retainer: r,
}) => {
  const bundles: string[] = [];
  page.on('request', (request) => {
    if (/\/assets\/he-catalog-[^/]+\.js$/.test(request.url())) bundles.push(request.url());
  });
  await signIn(page, r.url, r.keys.user);
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(nav).toBeVisible();
  const original = await nav.evaluateHandle((node) => node);
  expect(bundles).toHaveLength(0);
  await chooseKeyLanguage(page, 'he');
  expect(bundles).toHaveLength(1);
  await expect(page.getByRole('navigation', { name: 'ניווט ראשי' })).toBeVisible();
  await chooseKeyLanguage(page, 'en');
  expect(bundles).toHaveLength(1);
  expect(await nav.evaluate((node, before) => node === before, original)).toBe(true);
});
