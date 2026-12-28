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
    // The page's own screen says who has it, with a small picture filled by itself.
    await page.goto(`${retainer.url}/app/pages/${made.id}`);
    const frame = page.frameLocator('iframe[title="Before your visit"]');
    await expect(frame.getByText(/^Hi (Dana Levi|Noa Bar)$/)).toBeVisible();
    await expect(page.getByText('Nobody has it yet. Sharing publishes it.')).toBeVisible();
    await expect(page.getByText('Not shared yet')).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/overview-draft.png` });

    // Open shows it whole, for anyone picked, and its form saves nothing.
    await page.getByRole('link', { name: 'Open draft' }).click();
    await page.getByRole('button', { name: /^Patient/ }).click();
    await page.getByRole('option', { name: 'Dana Levi' }).click();
    await expect(frame.getByText('Hi Dana Levi')).toBeVisible();
    await frame.getByRole('textbox').fill('<b>try</b>');
    await frame.getByRole('button', { name: 'Send' }).click();
    await expect(frame.getByRole('heading', { name: 'Preview: nothing was saved' })).toBeVisible();
    await expect(frame.getByText('<b>try</b>')).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/page.png` });

    // An open page follows the agent's next save by itself.
    const saved = await retainer.request(
      `/pages/${made.id}`,
      { revision: 1, edits: [{ oldText: 'Before your visit', newText: 'Before we meet' }] },
      user,
      'PATCH',
    );
    await expect(frame.getByRole('heading', { name: 'Before we meet' })).toBeVisible();

    // Sharing asks for whom, then publishes and copies the link.
    const share = page.getByRole('button', { name: 'Share', exact: true });
    const whom = page.getByRole('dialog', { name: 'Who is it for?' });
    await page.getByRole('link', { name: 'Before your visit', exact: true }).click();
    await share.click();
    await expect(whom.getByRole('button', { name: 'Copy link' })).toBeDisabled();
    await whom.getByRole('button', { name: /^Patient/ }).click();
    await page.getByRole('option', { name: 'Dana Levi' }).click();
    if (shots) await page.screenshot({ path: `${shots}/share.png` });
    await whom.getByRole('button', { name: 'Copy link' }).click();
    await expect(page.getByText(/Link for Dana Levi copied/)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Shared with 1' })).toBeVisible();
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
    await expect(
      page.getByText('The draft has newer changes that visitors don’t see.'),
    ).toBeVisible();
    await visitor.goto(address);
    await expect(visitor.getByText('Hi Dana Cohen')).toBeVisible();
    await expect(visitor.getByRole('heading', { name: 'Before we meet' })).toBeVisible();
    // The small picture is what visitors see, and the draft is one click away.
    await expect(frame.getByRole('heading', { name: 'Before we meet' })).toBeVisible();
    await page.getByRole('link', { name: 'Review draft' }).click();
    await expect(frame.getByRole('heading', { name: 'See you soon' })).toBeVisible();
    await expect(page.getByText('Unpublished changes')).toBeVisible();
    await page.goBack();
    // The answer shows on its own link without a reload.
    await expect(page.getByRole('button', { name: /^Answered / })).toBeVisible();
    await page.getByRole('button', { name: 'Publish changes' }).click();
    await expect(page.getByText(/1 link shows it now/)).toBeVisible();
    await visitor.reload();
    await expect(visitor.getByRole('heading', { name: 'See you soon' })).toBeVisible();

    // Going back to the first version changes what the link shows.
    const menu = async (name: string) => {
      await page.getByRole('button', { name: 'Page actions' }).click();
      await page.getByRole('menuitem', { name, exact: true }).click();
    };
    await page.getByRole('button', { name: 'Make version 1 live' }).click();
    await expect(page.getByRole('button', { name: 'Make version 2 live' })).toBeVisible();
    await page.getByRole('link', { name: 'Open version 2' }).click();
    await expect(page.getByRole('heading', { name: 'Version 2' })).toBeVisible();
    await expect(frame.getByRole('heading', { name: 'See you soon' })).toBeVisible();
    await visitor.reload();
    await expect(visitor.getByRole('heading', { name: 'Before we meet' })).toBeVisible();
    await page.goBack();

    // “Answered” opens the answers of that person alone.
    await page.getByRole('button', { name: /^Answered / }).click();
    await page.getByRole('button', { name: /alert/ }).click();
    const answers = page.getByRole('dialog', { name: 'Before your visit' });
    await expect(answers.locator('dd').first()).toHaveText('<script>alert(1)</script>');
    await answers.getByText('What the page showed then').click();
    await expect(answers.getByText('Dana Levi', { exact: true })).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/answers.png` });
    await page.keyboard.press('Escape');

    // They still open once that record is deleted.
    await page.goto(`${retainer.url}/app/pages/${made.id}`);
    await retainer.owner`update records set deleted_at = now() where id = ${dana}`;
    await page.getByRole('button', { name: /^Answered / }).click();
    await expect(page.getByText('Only answers sent through one link.')).toBeVisible();
    await expect(page.getByRole('button', { name: /alert/ })).toBeVisible();
    await retainer.owner`update records set deleted_at = null where id = ${dana}`;

    // The person's own record lists the answer too.
    await page.goto(`${retainer.url}/app/r/${dana}`);
    const onRecord = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Page answers', exact: true }) });
    await onRecord.getByRole('button', { name: /alert/ }).click();
    await expect(answers.locator('dd').first()).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/record-answer.png` });
    await answers.getByRole('button', { name: 'Delete answers' }).click();
    await expect(onRecord).toHaveCount(0);
    // With no answers left there is no tab, and a deleted one can still be found.
    await page.goto(`${retainer.url}/app/pages/${made.id}`);
    await expect(page.getByText(/^Version \d is live$/)).toBeVisible();
    await expect(page.getByRole('button', { name: /^Answers/ })).toHaveCount(0);
    await menu('Show deleted answers');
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

    await page.goto(`${retainer.url}/app/pages/${made.id}`);
    const links = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Shared with 2', exact: true }) })
      .last();
    await expect(links.getByRole('button', { name: 'Copy link' })).toHaveCount(2);
    if (shots) {
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${shots}/overview.png` });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${shots}/overview-dark.png` });
      await page.emulateMedia({ colorScheme: 'light' });
      await page.goto(`${retainer.url}/app/pages`);
      await expect(page.getByText('Shared with 2')).toBeVisible();
      await page.screenshot({ path: `${shots}/list.png` });
      await page.goBack();
    }
    // A person's row opens the page as they see it.
    await links.getByRole('link', { name: 'Dana Cohen' }).click();
    await expect(frame.getByText('Hi Dana Cohen')).toBeVisible();
    await page.goBack();
    await page
      .getByRole('listitem')
      .filter({ hasText: 'Dana Cohen' })
      .getByRole('button', { name: 'Link actions' })
      .click();
    await page.getByRole('menuitem', { name: 'Stop sharing' }).click();
    await page.getByRole('button', { name: 'Stop link' }).click();
    await expect(page.getByText('Stopped', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Shared with 1' })).toBeVisible();
    await visitor.reload();
    await expect(visitor.getByText(/^Hi /)).toHaveCount(0);

    await menu('Unpublish');
    await page.getByRole('button', { name: 'Unpublish page' }).click();
    await expect(page.getByText('Unpublished', { exact: true })).toBeVisible();
    await expect(share).toHaveCount(0);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(page.getByText(/^Version \d is live$/)).toBeVisible();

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
    // The draft names nobody, and the live page still needs someone.
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const whom = page.getByRole('dialog', { name: 'Who is it for?' });
    await expect(whom.getByText(/^The link shows version 1\./)).toBeVisible();
    await whom.getByRole('button', { name: /^Patient/ }).click();
    await page.getByRole('option', { name: 'Dana Levi' }).click();
    await whom.getByRole('button', { name: 'Copy link' }).click();
    await expect(page.getByText(/^Link for Dana Levi copied/)).toBeVisible();

    // A record chosen for one version never blocks another that shows none.
    await page.goto(`${retainer.url}/app/pages/${made.id}/view?record=${patient.record.id}`);
    await expect(page.frameLocator('iframe[title="Plan"]').getByText('Plan')).toBeVisible();

    // Published for everyone, the link that person holds can still be copied.
    await retainer.request(`/pages/${made.id}/publish`, { revision: 2 }, user);
    const { items } = await retainer.request(`/pages/${made.id}/links`, undefined, user);
    expect(items).toMatchObject([{ status: 'active', record: { id: patient.record.id } }]);
    await page.goto(`${retainer.url}/app/pages/${made.id}`);
    await page.getByRole('button', { name: 'Copy link' }).click();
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
    await expect(page.getByText('For everyone')).toBeVisible();
    await expect(page.getByText('Version 1 is live')).toBeVisible();
    for (const name of ['Page actions', 'Link actions', 'Copy link', 'Make version 1 live'])
      await expect(page.getByRole('button', { name })).toHaveCount(0);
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
        await page.getByRole('link', { name: 'Dana Levi' }).tap();
        await expect(page).toHaveURL(/\/view\?/);
        await expect(
          page.frameLocator('iframe[title="Before your visit"]').getByText('Hi Dana Levi'),
        ).toBeVisible();
        await fits('phone-view');

        await page.goto(link.url);
        await expect(page.getByText('Hi Dana Levi')).toBeVisible();
        await page.getByRole('textbox').tap();
        await page.getByRole('textbox').fill('כאב <ברך>');
        await page.getByRole('button', { name: 'Send' }).tap();
        await expect(page.getByRole('heading', { name: 'Thank you' })).toBeVisible();
        await page.goto(`${retainer.url}/app/pages/${made.id}?tab=submissions`);
        const dialog = page.getByRole('dialog');
        await page.getByRole('button', { name: /כאב/ }).tap();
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
