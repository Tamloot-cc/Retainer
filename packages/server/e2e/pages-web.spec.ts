import type { SharedPage } from '@retainer/shared';
import { INTAKE_FIELDS, INTAKE_HTML } from '../test/helpers/pages.js';
import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';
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
      await expect(page.getByText('No pages yet')).toBeVisible();
      if (shots) {
        await chooseKeyLanguage(page, 'he');
        await page.screenshot({ path: `${shots}/simple-he.png` });
      }
    });
  });

  test('a person looks at a page an agent made, shares it, reads answers and undoes', async ({
    page,
    context,
    retainer,
  }) => {
    test.slow();
    page.setDefaultTimeout(10_000);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const { user } = retainer.keys;
    const record = async (name: string) =>
      (await retainer.request('/objects/patient/records', { values: { name } }, user)).id;
    const [dana, noa] = [await record('Dana Levi'), await record('Noa Bar')];
    await signIn(page, retainer.url, user);
    await page.getByRole('link', { name: 'Pages', exact: true }).click();
    await expect(page.getByText('No pages yet')).toBeVisible();

    // Making one is the agent's job: the screen only gives the words to paste.
    await page.getByRole('button', { name: 'New page' }).click();
    const starter = page.getByRole('dialog', { name: 'Your agent makes the page' });
    if (shots) await page.screenshot({ path: `${shots}/new-page.png` });
    await starter.getByRole('button', { name: 'Copy' }).click();
    await expect(starter.getByText('Copied')).toBeVisible();
    expect(await page.evaluate('navigator.clipboard.readText()')).toContain('get_guide("pages")');
    await page.keyboard.press('Escape');

    const made = await retainer.request(
      '/pages',
      { title: 'Before your visit', html: INTAKE_HTML, ...INTAKE_FIELDS },
      user,
    );
    // The page opens filled, with nothing to choose or type.
    await page.goto(`${retainer.url}/app/pages/${made.id}`);
    const frame = page.frameLocator('iframe[title="Before your visit"]');
    await expect(frame.getByText(/^Hi (Dana Levi|Noa Bar)$/)).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/page.png` });
    await page.getByRole('button', { name: /^Patient/ }).click();
    await page.getByRole('option', { name: 'Dana Levi' }).click();
    await expect(frame.getByText('Hi Dana Levi')).toBeVisible();
    await frame.getByRole('textbox').fill('<b>try</b>');
    await frame.getByRole('button', { name: 'Send' }).click();
    await expect(frame.getByRole('heading', { name: 'Preview: nothing was saved' })).toBeVisible();
    await expect(frame.getByText('<b>try</b>')).toBeVisible();

    // An open page follows the agent's next save by itself.
    const saved = await retainer.request(
      `/pages/${made.id}`,
      { revision: 1, edits: [{ oldText: 'Before your visit', newText: 'Before we meet' }] },
      user,
      'PATCH',
    );
    await expect(frame.getByRole('heading', { name: 'Before we meet' })).toBeVisible();

    // One button publishes and copies the link.
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    await expect(page.getByText(/Link for Dana Levi copied/)).toBeVisible();
    const address = String(await page.evaluate('navigator.clipboard.readText()'));
    expect(address).toContain(`${retainer.pagesUrl}/p/`);
    const visitor = await context.newPage();
    await visitor.goto(address);
    await expect(visitor.getByText('Hi Dana Levi')).toBeVisible();
    await visitor.getByRole('textbox').fill('<script>alert(1)</script>');
    await visitor.getByRole('button', { name: 'Send' }).click();
    await expect(visitor.getByRole('heading', { name: 'Thank you' })).toBeVisible();

    // The link follows the record, and a design change waits for Publish.
    await retainer.request(`/records/${dana}`, { values: { name: 'Dana Cohen' } }, user, 'PATCH');
    await retainer.request(
      `/pages/${made.id}`,
      { revision: saved.revision, edits: [{ oldText: 'Before we meet', newText: 'See you soon' }] },
      user,
      'PATCH',
    );
    await expect(page.getByText('Unpublished changes')).toBeVisible();
    await visitor.goto(address);
    await expect(visitor.getByText('Hi Dana Cohen')).toBeVisible();
    await expect(visitor.getByRole('heading', { name: 'Before we meet' })).toBeVisible();
    if (shots) {
      await page.screenshot({ path: `${shots}/unpublished-changes.png` });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${shots}/unpublished-changes-dark.png` });
      await page.emulateMedia({ colorScheme: 'light' });
    }
    await page.getByRole('button', { name: 'Publish changes' }).click();
    await expect(page.getByText(/1 link shows it now/)).toBeVisible();
    await visitor.reload();
    await expect(visitor.getByRole('heading', { name: 'See you soon' })).toBeVisible();

    // Going back to the first version changes what the link shows.
    const menu = async (name: string) => {
      await page.getByRole('button', { name: 'Page actions' }).click();
      await page.getByRole('menuitem', { name, exact: true }).click();
    };
    await menu('Versions');
    if (shots) await page.screenshot({ path: `${shots}/versions.png` });
    await page.getByRole('button', { name: 'Make version 1 live' }).click();
    await expect(page.getByRole('button', { name: 'Make version 2 live' })).toBeVisible();
    await page.getByRole('button', { name: 'Look at version 2' }).click();
    await expect(page.getByText('You’re looking at version 2')).toBeVisible();
    await expect(frame.getByRole('heading', { name: 'See you soon' })).toBeVisible();
    await visitor.reload();
    await expect(visitor.getByRole('heading', { name: 'Before we meet' })).toBeVisible();

    await page.getByRole('button', { name: /^Answers/ }).click();
    await page.getByRole('link', { name: /alert/ }).click();
    const answers = page.getByRole('dialog', { name: 'Before your visit' });
    await expect(answers.locator('dd').first()).toHaveText('<script>alert(1)</script>');
    await answers.getByText('What the page showed then').click();
    await expect(answers.getByText('Dana Levi', { exact: true })).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/answers.png` });
    await answers.getByRole('button', { name: 'Delete answers' }).click();
    await expect(page.getByText('No answers yet')).toBeVisible();
    await page.getByLabel('Show deleted answers').check();
    await page.getByRole('button', { name: /^Restore answers from/ }).click();
    await expect(page.getByText('No deleted answers')).toBeVisible();

    // The record lists the page, with its own link.
    await page.goto(`${retainer.url}/app/r/${noa}`);
    const listed = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Pages', exact: true }) });
    await listed.getByRole('button', { name: 'Share' }).click();
    await expect(page.getByText(/Link for Noa Bar copied/)).toBeVisible();
    await expect(listed.getByRole('button', { name: 'Copy link' })).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/record.png` });
    await listed.getByRole('link', { name: 'Before your visit' }).click();
    await expect(frame.getByText('Hi Noa Bar')).toBeVisible();

    await menu('Links');
    const links = page.getByRole('dialog', { name: 'Links' });
    await expect(links.getByText('Active', { exact: true })).toHaveCount(2);
    if (shots) await page.screenshot({ path: `${shots}/links.png` });
    await links.getByRole('button', { name: 'Stop sharing' }).last().click();
    await links.getByRole('button', { name: 'Stop link' }).click();
    await expect(links.getByText('Stopped', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await visitor.reload();
    await expect(visitor.getByText(/^Hi /)).toHaveCount(0);

    await menu('Unpublish');
    await page.getByRole('button', { name: 'Unpublish page' }).click();
    await expect(page.getByText('Unpublished', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(page.getByText('Published', { exact: true })).toBeVisible();

    await menu('Delete');
    await page.getByRole('button', { name: 'Delete page' }).click();
    const gone = page.locator('span').filter({ hasText: /^Deleted Before your visit/ });
    await expect(gone.first()).toBeVisible();
    await gone.getByRole('button', { name: 'Restore', exact: true }).click();
    await expect(page.getByText('Restored.')).toBeVisible();
    await expect(page.getByRole('link', { name: /Before your visit/ })).toBeVisible();
  });

  test('sharing follows the live version while the draft shows something else', async ({
    page,
    context,
    retainer,
  }) => {
    const { user } = retainer.keys;
    const patient = await retainer.request(
      '/objects/patient/records',
      { values: { name: 'Dana Levi' } },
      user,
    );
    const made = await retainer.request(
      '/pages',
      { title: 'Plan', html: '<p>Plan', object: 'patient', fields: ['name'], publish: true },
      user,
    );
    await retainer.request(`/pages/${made.id}`, { revision: 1, object: null }, user, 'PATCH');
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: retainer.url });
    await signIn(page, retainer.url, user);
    await page.goto(`${retainer.url}/app/pages/${made.id}`);
    await expect(page.getByText('Unpublished changes')).toBeVisible();
    // The draft names nobody, and the live page still needs someone.
    const share = page.getByRole('button', { name: 'Share', exact: true });
    await expect(share).toBeDisabled();
    await page.goto(`${retainer.url}/app/pages/${made.id}?version=1`);
    await expect(page.getByLabel('Patient', { exact: true })).toBeVisible();
    await share.click();
    await expect(page.getByText(/^Link for Dana Levi copied/)).toBeVisible();

    // A record chosen for one version never blocks another that shows none.
    await page.goto(`${retainer.url}/app/pages/${made.id}?record=${patient.record.id}`);
    await expect(page.frameLocator('iframe[title="Plan"]').getByText('Plan')).toBeVisible();

    // Published for everyone, the link that person holds can still be copied.
    await retainer.request(`/pages/${made.id}/publish`, { revision: 2 }, user);
    const { items } = await retainer.request(`/pages/${made.id}/links`, undefined, user);
    expect(items).toMatchObject([{ status: 'active', record: { id: patient.record.id } }]);
    await page.goto(`${retainer.url}/app/pages/${made.id}`);
    await page.getByRole('button', { name: 'Page actions' }).click();
    await page.getByRole('menuitem', { name: 'Links', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Copy link' }).click();
    await expect(page.getByText(/^Link for Dana Levi copied/)).toBeVisible();
  });

  test('a reader sees the page and its answers, and no way to change or share', async ({
    page,
    retainer,
  }) => {
    const { user, reader } = retainer.keys;
    const made = await retainer.request('/pages', { title: 'Shared', html: '<p>One' }, user);
    await retainer.request(`/pages/${made.id}/share`, {}, user);
    await signIn(page, retainer.url, reader);
    await page.goto(`${retainer.url}/app/pages/${made.id}`);
    await expect(page.frameLocator('iframe[title="Shared"]').getByText('One')).toBeVisible();
    for (const name of ['Share', 'Publish', 'Publish changes'])
      await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Page actions' }).click();
    await expect(page.getByRole('menuitem')).toHaveText(['Links', 'Versions']);
    await page.getByRole('menuitem', { name: 'Links' }).click();
    const links = page.getByRole('dialog', { name: 'Links' });
    await expect(links.getByText('For everyone')).toBeVisible();
    for (const name of ['Copy link', 'Stop sharing'])
      await expect(links.getByRole('button', { name })).toHaveCount(0);
    // A failed load is an error, never “no answers”.
    await page.route('**/v1/page-submissions?**', (route) =>
      route.fulfill({ status: 403, json: { error: { code: 'forbidden', message: 'No' } } }),
    );
    await page.goto(`${retainer.url}/app/pages/${made.id}?tab=submissions`);
    await expect(page.getByText('Couldn’t load the answers')).toBeVisible();
    await expect(page.getByText('No answers yet')).toHaveCount(0);
  });

  for (const locale of ['en', 'he'] as const)
    test(`fits a phone in ${locale === 'he' ? 'Hebrew' : 'English'}`, async ({
      browser,
      retainer,
    }) => {
      const he = locale === 'he';
      const { user } = retainer.keys;
      const { id: dana } = await retainer.request(
        '/objects/patient/records',
        { values: { name: 'Dana Levi' } },
        user,
      );
      const made = await retainer.request(
        '/pages',
        { title: 'Before your visit', html: INTAKE_HTML, ...INTAKE_FIELDS },
        user,
      );
      const link: SharedPage = await retainer.request(
        `/pages/${made.id}/share`,
        { record: dana },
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
        await fits('phone-list');
        await page.goto(`${retainer.url}/app/pages/${made.id}`);
        await expect(
          page.frameLocator('iframe[title="Before your visit"]').getByText('Hi Dana Levi'),
        ).toBeVisible();
        await fits('phone-page');
        await page.getByRole('button', { name: he ? 'פעולות בדף' : 'Page actions' }).tap();
        await page.getByRole('menuitem', { name: he ? 'קישורים' : 'Links' }).tap();
        const dialog = page.getByRole('dialog');
        await expect(dialog.getByRole('link', { name: 'Dana Levi' })).toBeVisible();
        await fits('phone-links');

        await page.goto(link.url);
        await expect(page.getByText('Hi Dana Levi')).toBeVisible();
        await page.getByRole('textbox').tap();
        await page.getByRole('textbox').fill('כאב <ברך>');
        await page.getByRole('button', { name: 'Send' }).tap();
        await expect(page.getByRole('heading', { name: 'Thank you' })).toBeVisible();
        await page.goto(`${retainer.url}/app/pages?tab=submissions`);
        await page.getByRole('link', { name: /כאב/ }).tap();
        await expect(dialog.getByRole('link', { name: 'Dana Levi' })).toBeVisible();
        await expect(dialog.getByText('כאב <ברך>')).toBeVisible();
        await fits('phone-answers');
      } finally {
        await context.close();
      }
    });
});

test('without a Pages address, drafts are kept and the screen says what is missing', async ({
  page,
  retainer,
}) => {
  const made = await retainer.request('/pages', { title: 'Later', html: '<p>Hi' });
  await signIn(page, retainer.url, retainer.keys.user);
  await expect(page.getByRole('link', { name: 'Pages', exact: true })).toHaveCount(0);
  await page.goto(`${retainer.url}/app/pages/${made.id}`);
  await expect(page.getByText('RETAINER_PAGES_ORIGIN')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Share', exact: true })).toBeDisabled();
  await expect(page.locator('iframe')).toHaveCount(0);
});
