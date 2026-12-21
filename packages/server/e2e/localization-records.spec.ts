import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';
import { chooseKeyLanguage, isolatedName } from './localization-helpers.js';

for (const width of [1440, 320]) {
  test.describe(`record, review and schema localization at ${width}px`, () => {
    test.use({
      viewport: { width, height: 850 },
      locale: 'en-GB',
      hasTouch: width === 320,
      isMobile: width === 320,
    });

    test('retains original values and field identifiers across interface languages', async ({
      page,
      retainer: r,
    }, info) => {
      const mobile = width === 320;
      const title = 'דנה Levi · Acme Q4';
      const stage = 'שלב Stage';
      const option = 'מוכן Ready';
      await r.request(
        '/schema/changes',
        {
          operations: [
            {
              op: 'create_field',
              object: 'company',
              field: { name: 'score', label: 'Score', type: 'number' },
            },
            {
              op: 'create_field',
              object: 'company',
              field: {
                name: 'stage',
                label: stage,
                type: 'select',
                settings: {
                  options: [
                    { value: 'new', label: 'New' },
                    { value: 'ready', label: option },
                  ],
                },
              },
            },
          ],
        },
        r.keys.user,
      );
      const { record } = await r.request(
        '/objects/company/records',
        {
          values: { name: title, score: 12, stage: 'new' },
        },
        r.keys.user,
      );
      await r.request(
        `/records/${record.id}/facts`,
        { text: 'Prefers דנה as the contact person.' },
        r.keys.agent,
      );
      await r.request(`/records/${record.id}`, { values: { score: 33 } }, r.keys.agent, 'PATCH');

      await signIn(page, r.url, r.keys.user);
      for (const locale of ['en', 'he'] as const) {
        const he = locale === 'he';
        if (he) {
          if (mobile) await page.getByRole('button', { name: 'Open navigation' }).tap();
          await chooseKeyLanguage(page, 'he');
          if (mobile) await page.keyboard.press('Escape');
        }
        await page.goto(`${r.url}/app/r/${record.id}`);
        await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
        if (mobile)
          await page.getByRole('button', { name: he ? 'פרטים' : 'Details', exact: true }).tap();
        const edit = page.getByRole('button', {
          name: `${he ? 'עריכת' : 'Edit'} ${isolatedName(stage)}`,
          exact: true,
        });
        await expect(edit).toBeVisible();
        if (!mobile)
          await expect(
            page.getByText(he ? 'טעינת פעילות…' : 'Loading activity…', { exact: true }),
          ).toHaveCount(0);
        await page.screenshot({
          animations: 'disabled',
          path: info.outputPath(`record-${locale}-${width}.png`),
        });
        await edit.click();
        await expect(page.getByRole('option', { name: option, exact: true })).toBeVisible();
        await page.screenshot({
          animations: 'disabled',
          path: info.outputPath(`record-picker-${locale}-${width}.png`),
        });
        if (he) {
          const write = page.waitForRequest(
            (req) => req.url().endsWith(`/records/${record.id}`) && req.method() === 'PATCH',
          );
          await page.getByRole('option', { name: option, exact: true }).click();
          expect((await write).postDataJSON().values).toEqual({ stage: 'ready' });
          await expect(edit).toBeVisible();
        } else {
          await page.keyboard.press('Escape');
          await expect(edit).toBeFocused();
        }
        const historyName = `${he ? 'היסטוריה של' : 'History of'} ${isolatedName('Score')}`;
        await page.getByRole('button', { name: historyName, exact: true }).click();
        const history = page.getByRole('dialog', { name: historyName, exact: true });
        await expect(history).toBeVisible();
        await expect(history.getByText('12', { exact: true })).toBeVisible();
        await page.screenshot({
          animations: 'disabled',
          path: info.outputPath(`record-history-${locale}-${width}.png`),
        });
        await page.keyboard.press('Escape');
        if (mobile)
          await page.getByRole('button', { name: he ? 'פעילות' : 'Activity', exact: true }).tap();
        await page.getByRole('button', { name: he ? 'עובדות' : 'Facts', exact: true }).click();
        await expect(
          page.getByText('Prefers דנה as the contact person.', { exact: true }),
        ).toBeVisible();
        await page.screenshot({
          animations: 'disabled',
          path: info.outputPath(`record-facts-${locale}-${width}.png`),
        });

        await page.goto(`${r.url}/app/schema?object=company&field=stage`);
        const field = page.getByRole('dialog', { name: stage, exact: true });
        await expect(field).toBeVisible();
        await expect(
          field.getByText(`${isolatedName('Company')} · ${he ? 'שדה' : 'field'}`, { exact: true }),
        ).toBeVisible();
        await expect
          .poll(async () => {
            const bounds = await field.boundingBox();
            return bounds ? Math.round(he ? bounds.x : bounds.x + bounds.width) : null;
          })
          .toBe(he ? 0 : width);
        if (mobile) expect(Math.round((await field.boundingBox())?.width ?? 0)).toBe(width);
        await expect(
          field.getByText(he ? 'בחירה יחידה' : 'Single select', { exact: true }),
        ).toBeVisible();
        await page.screenshot({
          animations: 'disabled',
          path: info.outputPath(`schema-field-${locale}-${width}.png`),
        });
        await page.keyboard.press('Escape');

        await page.goto(`${r.url}/app/review`);
        await expect(
          page.getByRole('button', { name: he ? 'אישור' : 'Accept', exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText(he ? 'טעינת פריטים לבדיקה…' : 'Loading review items…', { exact: true }),
        ).toHaveCount(0);
        await page.screenshot({
          animations: 'disabled',
          path: info.outputPath(`review-${locale}-${width}.png`),
        });
        expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(
          width,
        );
      }
      const result = await r.request(`/records/${record.id}`);
      expect(result.fields).toMatchObject({ name: title, stage: 'ready', score: 12 });
    });
  });
}
