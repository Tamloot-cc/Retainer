import { readFile } from 'node:fs/promises';
import type { PageLinkDetail } from '@retainer/shared';
import { INTAKE_HTML, INTAKE_PARAMETERS } from '../test/helpers/pages.js';
import { expect, test } from './fixtures.js';
import { refreshVisiblePage, signIn } from './helpers.js';
import { chooseKeyLanguage } from './localization-helpers.js';

const shots = process.env.RETAINER_PAGES_SHOTS;

test.describe('with a Pages address', () => {
  test.use({ pagesFixture: true, workspaceTemplate: 'clinic' });

  test.describe('in Simple view', () => {
    test.use({ initialView: 'simple' });

    test('an admin hides the Pages link and brings it back', async ({ page, retainer }) => {
      await signIn(page, retainer.url, retainer.keys.user);
      const link = page
        .getByRole('navigation', { name: 'Main navigation' })
        .getByRole('link', { name: 'Pages', exact: true });
      await expect(link).toBeVisible();
      await page.getByRole('link', { name: 'Settings', exact: true }).click();
      const form = page.getByRole('form', { name: 'Simple view sidebar' });
      const choice = form.getByRole('checkbox', { name: 'Pages', exact: true });
      await expect(choice).toBeChecked();
      if (shots) await page.screenshot({ path: `${shots}/simple-en.png` });
      await choice.uncheck();
      await form.getByRole('button', { name: 'Save sidebar' }).click();
      await expect(link).toHaveCount(0);
      await choice.check();
      await form.getByRole('button', { name: 'Save sidebar' }).click();
      await link.click();
      await expect(page.getByRole('heading', { name: 'No pages yet' })).toBeVisible();
      if (shots) {
        await chooseKeyLanguage(page, 'he');
        await page.screenshot({ path: `${shots}/simple-he.png` });
      }
    });
  });

  test('a person writes, previews, publishes, shares, reads and undoes a page', async ({
    page,
    context,
    retainer,
  }) => {
    test.slow();
    await signIn(page, retainer.url, retainer.keys.user);
    await page.getByRole('link', { name: 'Pages', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'No pages yet' })).toBeVisible();
    await page.getByRole('link', { name: 'New page' }).click();
    await page.getByLabel('HTML file', { exact: true }).setInputFiles({
      name: 'survey.html',
      mimeType: 'text/html',
      buffer: Buffer.from(
        '<!doctype html><title>x</title><p id="hi"></p><form method="post" action="submit"><input name="topic" aria-label="Topic"><input name="topic" aria-label="More"><button>Send</button></form><script>document.querySelector("#hi").textContent = "Hi " + (window.retainer?.data?.name ?? "there")</script>',
      ),
    });
    await expect(page.getByLabel('Title')).toHaveValue('survey');
    await page.getByLabel('Title').fill('Visit survey');
    await page.getByText('Personalize each link').click();
    await page.getByRole('button', { name: 'Add input' }).click();
    const input = page.getByRole('group', { name: 'Input 1' });
    await input.getByLabel('Label').fill('Name');
    await input.getByLabel('Name in the page').fill('name');
    await page.getByRole('button', { name: 'Save draft' }).click();

    // Saving lands on the preview, which runs framed and saves nothing.
    await expect(page.getByRole('button', { name: 'Show preview' })).toBeVisible();
    await page.getByRole('textbox', { name: 'name', exact: true }).fill('Sample');
    await page.getByRole('button', { name: 'Show preview' }).click();
    const frame = page.frameLocator('iframe[title="Page preview"]');
    await expect(frame.getByText('Hi Sample')).toBeVisible();
    await expect(page.getByText('Preview. Its form saves nothing.')).toBeVisible();
    await frame.getByLabel('Topic').fill('<b>try</b>');
    await frame.getByRole('button', { name: 'Send' }).click();
    await expect(frame.getByRole('heading', { name: 'Preview: nothing was saved' })).toBeVisible();
    await expect(frame.getByText('<b>try</b>')).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/preview.png` });

    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByRole('button', { name: 'Publish page' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Create link' }).click();
    // An optional input leaves the choice between one public link and one for each person.
    await expect(page.getByRole('button', { name: 'Public', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.getByRole('button', { name: 'Check link' }).click();
    await expect(
      page.getByText('Nothing personal: every visitor sees the same page.'),
    ).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Create link' }).click();
    const address = await page.getByLabel('Link address').inputValue();
    expect(address).toContain(`${retainer.pagesUrl}/p/`);
    await page.getByRole('button', { name: 'Done' }).click();

    const visitor = await context.newPage();
    await visitor.goto(address);
    await expect(visitor.getByText('Hi there')).toBeVisible();
    await visitor.getByLabel('Topic').fill('<script>alert(1)</script>');
    await visitor.getByLabel('More').fill('שלום');
    await visitor.getByRole('button', { name: 'Send' }).click();
    await expect(visitor.getByRole('heading', { name: 'Thank you' })).toBeVisible();

    await page.getByRole('button', { name: /^Answers/ }).click();
    await page.getByRole('link', { name: /alert/ }).click();
    const answers = page.getByRole('dialog', { name: 'Visit survey' });
    await expect(answers.locator('dt')).toHaveText(['topic', 'topic']);
    await expect(answers.locator('dd')).toHaveText(['<script>alert(1)</script>', 'שלום']);
    if (shots) await page.screenshot({ path: `${shots}/answers.png` });
    await answers.getByRole('button', { name: 'Delete answers' }).click();
    await expect(page.getByRole('heading', { name: 'No answers yet' })).toBeVisible();
    await page.getByLabel('Show deleted answers').check();
    await page.getByRole('button', { name: /^Restore answers from/ }).click();
    await expect(page.getByRole('heading', { name: 'No deleted answers' })).toBeVisible();

    // Unpublishing pauses the link, publishing says what it reopens.
    await page.getByRole('button', { name: 'Page actions' }).click();
    await page.getByRole('menuitem', { name: 'Unpublish' }).click();
    await page.getByRole('button', { name: 'Unpublish page' }).click();
    await expect(page.getByText('Unpublished', { exact: true })).toBeVisible();
    await visitor.goto(address);
    await expect(visitor.getByText('Hi there')).toHaveCount(0);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(page.getByText('1 link opens again on version 1')).toBeVisible();
    await page.getByRole('button', { name: 'Publish page' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click();
    await visitor.goto(address);
    await expect(visitor.getByText('Hi there')).toBeVisible();

    await page.getByRole('button', { name: 'Links', exact: true }).click();
    await expect(page.getByText('Active', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Revoke', exact: true }).click();
    await page.getByRole('button', { name: 'Revoke link' }).click();
    await expect(page.getByText('Revoked', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy link' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Page actions' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete page' }).click();
    await expect(
      page.getByText(/Deleted Visit survey, with 1 link and 1 set of answers/),
    ).toBeVisible();
    await page
      .locator('span')
      .filter({ hasText: /^Deleted Visit survey/ })
      .getByRole('button', { name: 'Restore', exact: true })
      .click();
    await expect(page.getByText('Restored.')).toBeVisible();
    await expect(page.getByRole('link', { name: /Visit survey/ })).toBeVisible();
  });

  test('a newer draft is never overwritten, and unsaved work is not published', async ({
    page,
    retainer,
  }) => {
    const made = await retainer.request('/pages', { title: 'Shared', html: '<p>One' });
    await signIn(page, retainer.url, retainer.keys.user);
    await page.goto(`${retainer.url}/app/pages/${made.id}`);
    await page.getByLabel('Title').fill('Mine');
    await expect(page.getByText('You have unsaved changes')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
    await retainer.request(
      `/pages/${made.id}`,
      { revision: 1, html: '<p>Theirs' },
      undefined,
      'PATCH',
    );
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByText(/Someone changed this page since you opened it/)).toBeVisible();
    await expect(page.getByLabel('Title')).toHaveValue('Mine');
    await page.reload();
    await expect(page.getByLabel('Title')).toHaveValue('Shared');
    // The file comes back whole, and its code is never on screen.
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download' }).click(),
    ]);
    expect(file.suggestedFilename()).toBe('Shared.html');
    expect(await readFile(await file.path(), 'utf8')).toBe('<p>Theirs');
    await expect(page.getByText('<p>')).toHaveCount(0);

    // A draft saved while the question is open is not what the person agreed to.
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await retainer.request(
      `/pages/${made.id}`,
      { revision: 2, html: '<p>Later' },
      undefined,
      'PATCH',
    );
    const publish = page.getByRole('button', { name: 'Publish page' });
    await publish.click();
    await expect(page.getByText(/Someone changed this page since you opened it/)).toBeVisible();
    await refreshVisiblePage(page);
    await expect(page.getByText(/Someone saved a newer draft/)).toBeVisible();
    await expect(publish).toBeDisabled();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await publish.click();
    await expect(page.getByText('Create a link to share it. Nothing was sent.')).toBeVisible();
  });

  test('a reader sees answers and no way to change or share', async ({ page, retainer }) => {
    const { user, reader } = retainer.keys;
    const made = await retainer.request('/pages', { title: 'Shared', html: '<p>One' }, user);
    await retainer.request(`/pages/${made.id}/publish`, { revision: 1 }, user);
    await retainer.request(`/pages/${made.id}/links`, { version: 1, label: 'Desk' }, user);
    await signIn(page, retainer.url, reader);
    await page.goto(`${retainer.url}/app/pages/${made.id}?tab=links`);
    await expect(page.getByText('Desk')).toBeVisible();
    for (const name of ['Copy link', 'Revoke', 'Create link', 'Page actions', 'Preview'])
      await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Content' }).click();
    await expect(page.getByLabel('Title')).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Replace file' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Download' })).toBeEnabled();
    // A failed load is an error, never “no answers”.
    await page.route('**/v1/page-submissions?**', (route) =>
      route.fulfill({ status: 403, json: { error: { code: 'forbidden', message: 'No' } } }),
    );
    await page.getByRole('button', { name: /^Answers/ }).click();
    await expect(page.getByText('Couldn’t load the answers')).toBeVisible();
    await expect(page.getByText('No answers yet')).toHaveCount(0);
  });

  for (const locale of ['en', 'he'] as const)
    test(`fits a phone in ${locale === 'he' ? 'Hebrew' : 'English'}`, async ({
      browser,
      retainer,
    }) => {
      const { user } = retainer.keys;
      const { id: dana } = await retainer.request(
        '/objects/patient/records',
        { values: { name: 'Dana Levi' } },
        user,
      );
      const made = await retainer.request(
        '/pages',
        { title: 'Before your visit', html: INTAKE_HTML, parameters: INTAKE_PARAMETERS },
        user,
      );
      await retainer.request(`/pages/${made.id}/publish`, { revision: 1 }, user);
      const link: PageLinkDetail = await retainer.request(
        `/pages/${made.id}/links`,
        { version: 1, inputs: { patient: dana, time: '10:00' } },
        user,
      );
      const context = await browser.newContext({
        hasTouch: true,
        isMobile: true,
        viewport: { width: 390, height: 844 },
      });
      const page = await context.newPage();
      try {
        await signIn(page, retainer.url, user);
        const he = locale === 'he';
        if (he) {
          await page.setViewportSize({ width: 1280, height: 844 });
          await chooseKeyLanguage(page, 'he');
          await page.setViewportSize({ width: 390, height: 844 });
        }
        const fits = async (name: string) => {
          expect(
            await page.locator('html').evaluate((element) => element.scrollWidth),
            name,
          ).toBeLessThanOrEqual(390);
          if (shots) await page.screenshot({ path: `${shots}/${name}-${locale}.png` });
        };
        await page.goto(`${retainer.url}/app/pages`);
        await expect(page.getByRole('link', { name: /Before your visit/ })).toBeVisible();
        await fits('list');
        for (const [tab, text] of [
          ['content', he ? 'שמירת הטיוטה' : 'Save draft'],
          ['preview', he ? 'הצגת תצוגה מקדימה' : 'Show preview'],
          ['links', he ? 'העתקת קישור' : 'Copy link'],
          ['submissions', he ? 'אין עדיין תשובות' : 'No answers yet'],
        ] as const) {
          await page.goto(`${retainer.url}/app/pages/${made.id}?tab=${tab}`);
          await expect(page.getByText(text, { exact: true })).toBeVisible();
          await fits(tab);
        }
        await page
          .getByRole('button', { name: he ? 'יצירת קישור' : 'Create link', exact: true })
          .tap();
        const dialog = page.getByRole('dialog');
        // The recipient is required, so there is no public link to choose.
        await expect(
          dialog.getByRole('button', { name: he ? 'ציבורי' : 'Public', exact: true }),
        ).toHaveCount(0);
        await dialog.getByRole('button', { name: /^Patient/ }).tap();
        const option = page.getByRole('option', { name: 'Dana Levi' });
        const box = await option.boundingBox();
        expect(box?.height).toBeGreaterThanOrEqual(44);
        await option.tap();
        await dialog.getByLabel('Appointment time', { exact: true }).fill('11:00');
        await fits('create-link');
        await dialog.getByRole('button', { name: he ? 'בדיקת הקישור' : 'Check link' }).tap();
        await expect(dialog.getByText('Dana Levi')).toBeVisible();
        await expect(dialog.getByText('11:00')).toBeVisible();
        await fits('check-link');

        await page.goto(link.url ?? '');
        await expect(page.getByText('Hi Dana Levi, your appointment is at 10:00.')).toBeVisible();
        await page.getByRole('textbox').tap();
        await page.getByRole('textbox').fill('כאב <ברך>');
        await page.getByRole('button', { name: 'Send' }).tap();
        await expect(page.getByRole('heading', { name: 'Thank you' })).toBeVisible();
        await page.goto(`${retainer.url}/app/pages?tab=submissions`);
        await page.getByRole('link', { name: /כאב/ }).tap();
        await expect(
          page.getByRole('dialog').getByRole('link', { name: 'Dana Levi' }),
        ).toBeVisible();
        await expect(page.getByRole('dialog').getByText('כאב <ברך>')).toBeVisible();
        await fits('answers');
      } finally {
        await context.close();
      }
    });
});

test('without a Pages address, drafts work and the screen says what is missing', async ({
  page,
  retainer,
}) => {
  const made = await retainer.request('/pages', { title: 'Later', html: '<p>Hi' });
  await signIn(page, retainer.url, retainer.keys.user);
  await expect(page.getByRole('link', { name: 'Pages', exact: true })).toHaveCount(0);
  await page.goto(`${retainer.url}/app/pages/${made.id}`);
  await expect(page.getByText('RETAINER_PAGES_ORIGIN')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Preview', exact: true })).toHaveCount(0);
  await page.getByLabel('Title').fill('Later, edited');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByRole('heading', { name: 'Later, edited' })).toBeVisible();
  await page.getByRole('button', { name: /^Answers/ }).click();
  await expect(page.getByRole('heading', { name: 'No answers yet' })).toBeVisible();
});
