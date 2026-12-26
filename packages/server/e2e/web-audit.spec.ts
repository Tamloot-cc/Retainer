import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { expectHint, refreshVisiblePage, signIn } from './helpers.js';
import { isolatedName } from './localization-helpers.js';
import { selectInitialView } from './view-fixture.js';

const mainLink = (page: Page, name: string) =>
  page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name, exact: true });

function signal() {
  let resolve = () => {};
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

async function selectDraftText(box: Locator, from: number, to: number) {
  await box.evaluate(
    (element, range) => {
      const field = element as unknown as { setSelectionRange(from: number, to: number): void };
      field.setSelectionRange(range.from, range.to);
    },
    { from, to },
  );
}

function selectionOf(box: Locator) {
  return box.evaluate((element) => {
    const field = element as unknown as { selectionStart: number; selectionEnd: number };
    return [field.selectionStart, field.selectionEnd];
  });
}

async function capture(page: Page, name: string) {
  const dir = process.env.RETAINER_AUDIT_SCREENSHOTS;
  if (dir) await page.screenshot({ path: join(dir, `${name}.png`), animations: 'disabled' });
}

async function touchTarget(control: Locator) {
  await expect(control).toBeInViewport();
  const box = await control.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(44);
  expect(box?.height).toBeGreaterThanOrEqual(44);
}

async function adjacentTargets(first: Locator, second: Locator) {
  await touchTarget(first);
  await touchTarget(second);
  const [a, b] = await Promise.all([first.boundingBox(), second.boundingBox()]);
  if (!a || !b) throw new Error('Missing touch targets');
  expect(a.x + a.width <= b.x || b.x + b.width <= a.x).toBe(true);
}

test('review shortcuts keep the assertion ID through reorder, insertion and removal', async ({
  page,
  retainer: r,
}) => {
  async function propose(name: string) {
    const { record } = await r.request(
      '/objects/person/records',
      { values: { name, jobTitle: 'Analyst' } },
      r.keys.user,
    );
    await r.request(
      `/records/${record.id}`,
      { values: { jobTitle: 'Director' } },
      r.keys.agent,
      'PATCH',
    );
    return record.id as string;
  }
  await propose('First person');
  const second = await propose('Second person');
  const third = await propose('Third person');
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/review?tab=pendingAssertions`);
  const active = page.locator('[data-review-card][data-active]');
  const pending = () => r.request('/review');
  const original = (await pending()).pendingAssertions as { id: string; recordId: string }[];

  await expect(active).toContainText('First person');
  await page.keyboard.press('j');
  await expect(active).toContainText('Second person');

  const pattern = '**/v1/review?**';
  await page.route(pattern, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.pendingAssertions.reverse();
    await route.fulfill({ response, json });
  });
  // Delete a neighbor to move Second to another index and reorder the survivors.
  await r.request(`/assertions/${original[0]?.id}/reject`, {}, r.keys.user);
  await refreshVisiblePage(page);
  await expect(page.getByRole('link', { name: 'First person' })).toHaveCount(0);
  await expect(active).toContainText('Second person');
  await page.keyboard.press('x');
  await expect(page.getByRole('checkbox', { name: 'Select Second person jobTitle' })).toBeChecked();

  const inserted = await propose('Inserted person');
  await refreshVisiblePage(page);
  await expect(page.getByRole('link', { name: 'Inserted person' })).toBeVisible();
  await expect(active).toContainText('Second person');
  await page.keyboard.press('a');
  await expect(page.getByText('Value accepted', { exact: true })).toBeVisible();
  expect((await r.request(`/records/${second}`)).fields.jobTitle).toBe('Director');
  // The vanished target is disarmed. R reveals a survivor, then R acts on it.
  await expect(active).toHaveCount(0);
  await page.keyboard.press('r');
  await expect(active).toBeInViewport();
  expect((await pending()).pendingAssertions).toHaveLength(2);
  const selectedThird = (await active.getByRole('link', { name: 'Third person' }).count()) > 0;
  const next = selectedThird ? third : inserted;
  const nextId = ((await pending()).pendingAssertions as typeof original).find(
    (row) => row.recordId === next,
  )?.id;
  await page.keyboard.press('r');
  await expect(page.getByText('Value rejected', { exact: true })).toBeVisible();
  expect((await r.request(`/assertions/${nextId}`)).status).toBe('rejected');
  expect((await pending()).pendingAssertions).toHaveLength(1);
  // Let the final review refetch finish before the fixture closes its server.
  await page.unrouteAll({ behavior: 'wait' });
});

test('review reveals hidden decisions after load, scroll and resize before acting', async ({
  page,
  retainer: r,
}) => {
  const { record } = await r.request(
    '/objects/person/records',
    { values: { name: 'Dana Levi', jobTitle: 'Analyst' } },
    r.keys.user,
  );
  await r.request(
    `/records/${record.id}`,
    { values: { jobTitle: 'Director' } },
    r.keys.agent,
    'PATCH',
  );
  await page.setViewportSize({ width: 700, height: 420 });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/review?tab=pendingAssertions`);
  const card = page.getByRole('region', { name: 'Dana Levi' });
  const accept = card.getByRole('button', { name: 'Accept', exact: true });
  await expect(accept).toBeVisible();
  await expect(accept).not.toBeInViewport({ ratio: 1 });
  await page.keyboard.press('a');
  await expect(accept).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Value accepted')).toHaveCount(0);
  await capture(page, 'review-revealed');

  const toTop = () =>
    card.evaluate((element) => {
      const scroll = element.closest('.overflow-y-auto');
      if (scroll) scroll.scrollTop = 0;
    });
  await toTop();
  await page.keyboard.press('r');
  await expect(accept).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Value rejected')).toHaveCount(0);

  await page.setViewportSize({ width: 1440, height: 1000 });
  await toTop();
  await expect(accept).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 700, height: 420 });
  await expect(accept).not.toBeInViewport({ ratio: 1 });
  await page.keyboard.press('a');
  await expect(accept).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Value accepted')).toHaveCount(0);
  await page.keyboard.press('a');
  await expect(page.getByText('Value accepted')).toBeVisible();
});

test('keyboard decisions work after revealing the controls of a long Review card', async ({
  page,
  retainer: r,
}) => {
  const current = 'Analyst involved in the international renewal. '.repeat(30);
  const proposal = 'Director responsible for the international rollout. '.repeat(35);
  const { record } = await r.request(
    '/objects/person/records',
    { values: { name: 'Long proposal', jobTitle: current } },
    r.keys.user,
  );
  await r.request(
    `/records/${record.id}`,
    { values: { jobTitle: proposal } },
    r.keys.agent,
    'PATCH',
  );
  await page.setViewportSize({ width: 700, height: 520 });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/review?tab=pendingAssertions`);
  const card = page.getByRole('region', { name: 'Long proposal' });
  const accept = card.getByRole('button', { name: 'Accept', exact: true });
  await expect(accept).toBeVisible();
  expect((await card.boundingBox())?.height).toBeGreaterThan(520);
  await expect(accept).not.toBeInViewport({ ratio: 1 });
  await page.keyboard.press('x');
  await expect(accept).toBeInViewport({ ratio: 1 });
  const checkbox = card.getByRole('checkbox');
  await expect(checkbox).not.toBeChecked();
  await page.keyboard.press('x');
  await expect(checkbox).toBeChecked();
  await accept.scrollIntoViewIfNeeded();
  await page.keyboard.press('a');
  await expect(page.getByText('Value accepted')).toBeVisible();
});

test('late comment success preserves newer edits, selection and the remounted draft', async ({
  page,
  retainer: r,
}) => {
  const { record } = await r.request('/objects/person/records', { values: { name: 'Dana Levi' } });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/r/${record.id}?tab=comments`);
  const box = page.getByRole('textbox', { name: 'Add a comment' });
  const release = signal();
  const saved = signal();
  const keys: (string | undefined)[] = [];
  await page.route('**/v1/records/*/comments', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    keys.push(route.request().headers()['idempotency-key']);
    if (keys.length === 2) return route.abort();
    const response = await route.fetch();
    if (keys.length === 1) {
      saved.resolve();
      await release.promise;
    }
    await route.fulfill({ response });
  });
  try {
    await box.fill('First update');
    await box.press('ControlOrMeta+Enter');
    await saved.promise;
    await box.fill('Second update — still typing');
    await page.getByRole('button', { name: 'Timeline', exact: true }).click();
    await page.getByRole('button', { name: /Activity type/ }).click();
    await page.getByRole('option', { name: 'Record changes' }).click();
    await page.keyboard.press('Escape');
    await expect(box).toHaveCount(0);
    await page.getByRole('button', { name: /^Comments/ }).click();
    await expect(box).toHaveValue('Second update — still typing');
    await box.focus();
    await selectDraftText(box, 3, 7);
  } finally {
    release.resolve();
  }
  await expect(page.getByRole('list', { name: 'Comments' })).toContainText('First update');
  await expect(box).toHaveValue('Second update — still typing');
  await expect(box).toBeFocused();
  expect(await selectionOf(box)).toEqual([3, 7]);
  await box.press('ControlOrMeta+Enter');
  await expect(page.getByRole('alert')).toContainText('Couldn’t post your comment. Try again.');
  await expect(box).toHaveValue('Second update — still typing');
  await capture(page, 'comment-draft');
  await box.press('ControlOrMeta+Enter');
  await expect(box).toHaveValue('');
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).not.toBe(keys[0]);
  expect(keys[2]).toBe(keys[1]);
  expect((await r.request(`/records/${record.id}/comments`)).items).toHaveLength(2);
});

test('Back from a full record restores a filtered, sorted grid and revalidates selection', async ({
  page,
  retainer: r,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  const ids = new Map<string, string>();
  for (let i = 0; i < 30; i++) {
    const title = String(i).padStart(2, '0');
    const { record } = await r.request('/objects/person/records', {
      values: { name: `Morgan ${title}`, jobTitle: `Role ${title}` },
    });
    ids.set(title, record.id);
  }
  await r.request('/objects/person/records', { values: { name: 'Dana Levi' } });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/o/person`);
  const grid = page.getByRole('region', { name: 'People' });
  const row = grid.getByRole('link', { name: 'Morgan 20', exact: true });
  const search = page.getByRole('searchbox', { name: 'Search this view' });
  await page.getByRole('button', { name: 'Search this view' }).click();
  await search.fill('Morgan');
  await expect(grid.getByRole('link', { name: 'Dana Levi' })).toHaveCount(0);
  await grid.getByRole('button', { name: 'Job title', exact: true }).click();
  await expect(page).toHaveURL(/sort=/);
  await grid.getByRole('checkbox', { name: 'Select \u2068Morgan 19\u2069' }).check();
  await grid.getByRole('checkbox', { name: 'Select \u2068Morgan 20\u2069' }).check();
  await expect(page.getByText('2 selected')).toBeVisible();
  await row.click();
  const sheet = page.getByRole('dialog', { name: 'Morgan 20' });
  await sheet.getByRole('link', { name: 'Open full page' }).click();
  await expect(page.getByRole('heading', { name: 'Morgan 20' })).toBeVisible();
  await r.request(`/records/${ids.get('19')}`, undefined, r.keys.user, 'DELETE');
  await page.goBack();
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page).toHaveURL(/sort=/);
  await expect(grid.getByRole('link', { name: 'Dana Levi' })).toHaveCount(0);
  await expect(grid.getByRole('link', { name: 'Morgan 19' })).toHaveCount(0);
  await expect(row).toBeFocused();
  await expect(row).toBeInViewport();
  await expect(page.getByText('1 selected')).toBeVisible();
  await expect(grid.getByRole('checkbox', { name: 'Select \u2068Morgan 20\u2069' })).toBeChecked();
  await capture(page, 'list-restored');
  await page.getByRole('button', { name: 'Clear selection' }).click();
  await expect(search).toHaveValue('Morgan');
  const newView = await r.request(
    '/objects/person/views',
    { name: 'All titles', kind: 'table' },
    r.keys.user,
  );
  await refreshVisiblePage(page);
  await page.getByText('All titles', { exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`view=${newView.id}`));
  await page.goBack();
  await expect(search).toHaveValue('Morgan');
});

test('Calendar restores the civil month and period after document Back and honors a deep link', async ({
  page,
  retainer: r,
}) => {
  await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'));
  await page.setViewportSize({ width: 700, height: 520 });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/calendar`);
  await expect(page.getByRole('button', { name: 'Calendar view: Agenda' })).toBeVisible();
  await page.evaluate(`(() => {
    for (const key of ['m', 'j', 'j']) document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  })()`);
  const heading = page.getByRole('button', { name: 'February 2027, choose a date' });
  await expect(heading).toBeVisible();
  await expect(page).toHaveURL(/date=2027-02-/);
  await page.goto(`${r.url}/app/`);
  await page.goBack();
  await expect(heading).toBeVisible();
  await expect(page.getByRole('button', { name: 'Calendar view: Month' })).toBeVisible();
  await capture(page, 'calendar-restored');
  await page.goto(`${r.url}/app/calendar?date=2027-03-14&period=day&zone=Asia%2FJerusalem`);
  await expect(page.getByRole('button', { name: 'March 14, 2027, choose a date' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Calendar view: Day' })).toBeVisible();
});

test.describe('touch and mixed direction', () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 320, height: 568 },
    timezoneId: 'UTC',
    locale: 'en-US',
  });

  test('puts both review values and 44px actions on the first screen', async ({
    page,
    retainer: r,
  }) => {
    const { record } = await r.request(
      '/objects/person/records',
      { values: { name: 'Dana Levi', jobTitle: 'Analyst' } },
      r.keys.user,
    );
    await r.request(
      `/records/${record.id}`,
      { values: { jobTitle: 'Director' } },
      r.keys.agent,
      'PATCH',
    );
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/review`);
    const queues = page.getByRole('combobox', { name: 'Review queue' });
    await expect(queues.locator('option')).toHaveText(['All (1)', 'Proposed updates (1)']);
    await expect(queues).toHaveValue('all');
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
      await expect(page.getByText('Analyst', { exact: true })).toBeInViewport({ ratio: 1 });
      await expect(page.getByText('Director', { exact: true })).toBeInViewport({ ratio: 1 });
      await touchTarget(queues);
      await touchTarget(page.getByRole('button', { name: 'Accept', exact: true }));
      await touchTarget(page.getByRole('button', { name: 'Reject', exact: true }));
      await capture(page, `review-${width}`);
    }
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.locator('html').evaluate((html) => {
      html.dir = 'rtl';
    });
    await expect(page.locator('html')).toHaveClass('dark');
    await capture(page, 'review-dark-rtl');
  });

  test('names the event, checks ambiguous deletion and puts focus on Close', async ({
    page,
    retainer: r,
  }) => {
    const title = 'סיכום פגישה — Acme 12/12, 09:30';
    const event = await r.request('/events', {
      type: 'conversation',
      channel: 'zoom',
      occurredAt: '2026-10-12T13:41:32Z',
      title,
      participants: [{ handle: 'missing@example.test' }],
    });
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/e/${event.id}`);
    const actions = page.getByRole('button', { name: 'Event actions' });
    const edit = page.getByRole('link', { name: 'Edit fields' });
    const openDelete = async () => {
      await actions.click();
      const remove = page.getByRole('menuitem', { name: 'Delete event' });
      await touchTarget(remove);
      await remove.click();
    };
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
      await adjacentTargets(edit, actions);
    }
    const stamps = page.locator('bdi > time');
    await expect(stamps).toHaveCount(2);
    await expect(page.getByRole('heading', { name: title }).locator('bdi')).toHaveCSS(
      'direction',
      'rtl',
    );
    for (const direction of ['ltr', 'rtl']) {
      await page.locator('html').evaluate((html, dir) => {
        html.dir = dir;
      }, direction);
      await expect(stamps.first()).toHaveCSS('direction', 'ltr');
      await expect(stamps.last()).toHaveCSS('direction', 'ltr');
      await expect(stamps.first()).toHaveText('10/12/2026, 1:41:32 PM');
      await expect(stamps.last()).toHaveText('10/12/2026, 1:41:32 PM');
      for (const stamp of await stamps.all()) {
        expect(
          await stamp.evaluate((element) => {
            const node = element.firstChild;
            const length = node?.textContent?.length;
            if (!node || !length) return false;
            const range = element.ownerDocument.createRange();
            range.setStart(node, 0);
            range.setEnd(node, 1);
            const start = range.getBoundingClientRect().x;
            range.setStart(node, length - 1);
            range.setEnd(node, length);
            return start < range.getBoundingClientRect().x;
          }),
        ).toBe(true);
      }
      await capture(page, `event-${direction}`);
    }
    await page.locator('html').evaluate((html) => {
      html.dir = 'ltr';
    });
    const participant = page.getByRole('button', {
      name: 'Remove \u2068missing@example.test\u2069',
      exact: true,
    });
    await participant.scrollIntoViewIfNeeded();
    await touchTarget(participant);
    await page.setViewportSize({ width: 320, height: 568 });
    await participant.scrollIntoViewIfNeeded();
    await touchTarget(participant);
    const path = `**/v1/events/${event.id}`;
    let deletes = 0;
    let checks = 0;
    let offline = true;
    await page.route(path, async (route) => {
      if (route.request().method() === 'DELETE') {
        deletes++;
        if (deletes === 2) await route.fetch();
        return route.abort();
      }
      checks++;
      if (offline) return route.abort();
      return route.continue();
    });
    await openDelete();
    const dialog = page.getByRole('dialog', { name: 'Delete this event?' });
    await expect(dialog.getByText(title)).toBeVisible();
    await expect(dialog.getByText('Facts without another source', { exact: false })).toBeVisible();
    const close = dialog.getByRole('button', { name: 'Close' });
    await expect(close).toBeFocused();
    const remove = dialog.getByRole('button', { name: 'Delete event' });
    await touchTarget(remove);
    await remove.click();
    await expect(dialog.getByRole('alert')).toContainText('may have been deleted');
    await expect(close).toBeFocused();
    await expect(remove).toHaveCount(0);
    await capture(page, 'event-delete-recovery');
    const check = dialog.getByRole('button', { name: 'Check status' });
    await check.click();
    await expect(dialog.getByRole('alert')).toContainText('Couldn’t check the event');
    await close.click();
    await expect(actions).toBeFocused();
    expect(deletes).toBe(1);
    await openDelete();
    await expect(remove).toHaveCount(0);
    offline = false;
    await check.click();
    await expect(dialog.getByText(/event still exists/)).toBeVisible();
    expect(checks).toBe(2);
    await remove.click();
    await check.click();
    await expect(page.getByRole('heading', { name: 'Event deleted' })).toBeVisible();
    expect(deletes).toBe(2);
  });

  test('direct Comments and History links show different content above the fold', async ({
    page,
    retainer: r,
  }) => {
    const { record } = await r.request('/objects/person/records', {
      values: { name: 'Dana Levi', jobTitle: 'Analyst' },
    });
    await r.request(
      `/records/${record.id}/comments`,
      { body: 'Bring the Acme proposal.' },
      r.keys.user,
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/r/${record.id}?tab=comments`);
    await expect(page.getByRole('button', { name: /^Comments/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.getByText('Bring the Acme proposal.')).toBeInViewport();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Fields', exact: true })).toBeInViewport();
    await page.getByRole('button', { name: 'Activity', exact: true }).click();
    await expect(page.getByText('Bring the Acme proposal.')).toBeInViewport();
    await capture(page, 'record-comments');
    await page.goto(`${r.url}/app/r/${record.id}?tab=history`);
    await expect(page.getByRole('button', { name: /Activity type Record changes/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Timeline', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.getByText('Name set to')).toBeInViewport();
    await expect(page.getByText('Bring the Acme proposal.')).toHaveCount(0);
    await capture(page, 'record-history');

    await page.goto(`${r.url}/app/r/${record.id}`);
    const sections = page.getByRole('navigation', { name: 'Sections' });
    await expect(sections).toBeInViewport();
    const top = (await sections.boundingBox())?.y;
    const history = page.getByRole('button', { name: 'Timeline', exact: true });
    await page.getByRole('button', { name: /Activity type/ }).click();
    await page.getByRole('option', { name: 'Record changes' }).click();
    await page.keyboard.press('Escape');
    await expect(history).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('button', { name: /Activity type Record changes/ })).toBeVisible();
    expect((await sections.boundingBox())?.y).toBe(top);
    await page.getByRole('button', { name: 'Open navigation' }).click();
    await mainLink(page, 'Home').click();
    await page.goBack();
    await expect(history).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('button', { name: /Activity type Record changes/ })).toBeVisible();
    expect((await sections.boundingBox())?.y).toBe(top);
  });
});

test.describe('chat drafts and first-run actions', () => {
  test.use({ agentFixture: true });

  test('restores new and existing drafts with working contact references', async ({
    page,
    retainer: r,
  }) => {
    const contact = (
      await r.request('/objects/person/records', {
        values: { name: 'Morgan Lane', emails: 'morgan@example.test' },
      })
    ).record;
    const first = await r.request('/agent/chats', { client: 'web' }, r.keys.user);
    const second = await r.request('/agent/chats', { client: 'web' }, r.keys.user);
    const chatLink = (id: string) =>
      page
        .getByRole('link', { name: /Untitled chat/ })
        .and(page.locator(`[href="/app/chat/${id}"]`));
    r.anthropic?.enqueue({
      blocks: [{ type: 'text', text: 'Here is the follow-up.' }],
      stopReason: 'end_turn',
    });
    await signIn(page, r.url, r.keys.user);
    await mainLink(page, 'Chat').click();
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('/view Draft for a new chat');
    await mainLink(page, 'Home').click();
    await page.goBack();
    await expect(message).toHaveValue('Draft for a new chat');
    await expect(page.getByRole('button', { name: 'Remove View skill' })).toBeVisible();

    await chatLink(first.id).click();
    await expect(message).toHaveValue('');
    await message.fill('Follow up with @Morgan');
    await page.getByRole('option', { name: /Morgan Lane/ }).click();
    await expect(message).toHaveValue('Follow up with @Morgan Lane ');
    await mainLink(page, 'Chat').click();
    await chatLink(second.id).click();
    await expect(message).toHaveValue('');
    await message.fill('Draft for the second chat');
    await mainLink(page, 'Home').click();
    await page.goBack();
    await expect(message).toHaveValue('Draft for the second chat');
    await mainLink(page, 'Chat').click();
    await expect(message).toHaveValue('Draft for a new chat');
    await chatLink(first.id).click();
    await expect(message).toHaveValue('Follow up with @Morgan Lane ');
    await capture(page, 'chat-draft-restored');
    await message.press('Enter');
    await expect(page.getByText('Here is the follow-up.')).toBeVisible();
    await expect(message).toHaveValue('');
    const saved = await r.request(`/agent/chats/${first.id}`, undefined, r.keys.user);
    expect(JSON.stringify(saved.messages)).toContain(contact.id);
  });

  test('typing during a refused turn preserves a clean next draft and its skill', async ({
    page,
    retainer: r,
  }) => {
    const chat = await r.request('/agent/chats', { client: 'web' }, r.keys.user);
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/chat/${chat.id}`);
    const message = page.getByRole('textbox', { name: 'Message' });
    const attempted = signal();
    const release = signal();
    let sends = 0;
    await page.route('**/v1/agent/chats/*/stream', async (route) => {
      if (++sends === 1) {
        attempted.resolve();
        await release.promise;
      }
      await route.fulfill({ status: 503, body: 'Unavailable' });
    });
    try {
      await message.fill('First question');
      await message.press('Enter');
      await attempted.promise;
      await expect(message).toHaveValue('');
      await message.fill('Next question');
    } finally {
      release.resolve();
    }
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(message).toHaveValue('Next question');

    await message.fill('/view Saved request');
    await expect(page.getByRole('button', { name: 'Remove View skill' })).toBeVisible();
    await message.press('Enter');
    await expect(page.getByRole('alert')).toBeVisible();
    expect(sends).toBe(2);
    await expect(message).toHaveValue('Saved request');
    await expect(page.getByRole('button', { name: 'Remove View skill' })).toBeVisible();
  });

  test('uses one dashboard creation action and puts chat privacy behind the title', async ({
    browser,
    page,
    retainer: r,
  }) => {
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/dashboards`);
    await expect(page.getByText('What do you want to keep an eye on?')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open chat' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Describe your own' })).toHaveCount(1);
    await capture(page, 'dashboard-empty');
    await page.getByRole('link', { name: 'Describe your own' }).click();
    await expect(page).toHaveURL(/\/chat\?new=dashboard$/);
    await page.goto(`${r.url}/app/chat`);
    await expectHint(page, 'Chat', 'Only you can see your chats.');
    await expect(page.getByRole('list', { name: 'Suggestions' })).toBeVisible();
    await expect(
      page.getByText('Ask a question above to start one.', { exact: false }),
    ).toHaveCount(0);
    await capture(page, 'chat-empty');

    const phone = await browser.newContext({ hasTouch: true, isMobile: true });
    try {
      await selectInitialView(phone, 'off');
      const mobile = await phone.newPage();
      await signIn(mobile, r.url, r.keys.reader);
      await mobile.goto(`${r.url}/app/dashboards`);
      await expect(mobile.getByRole('link', { name: 'Describe your own' })).toHaveCount(0);
      await expect(mobile.getByRole('link', { name: 'Open chat' })).toHaveAttribute(
        'href',
        '/app/chat',
      );
      await mobile.getByRole('link', { name: 'Open chat' }).click();
      for (const width of [320, 390]) {
        await mobile.setViewportSize({ width, height: width === 320 ? 568 : 844 });
        await touchTarget(mobile.getByRole('button', { name: 'New chat' }));
        // The info text fits the screen, however narrow.
        await mobile.getByRole('button', { name: `About ${isolatedName('Chat')}` }).tap();
        const box = await mobile.getByRole('tooltip').locator('..').boundingBox();
        expect(box?.x).toBeGreaterThanOrEqual(0);
        expect((box?.x ?? 0) + (box?.width ?? width)).toBeLessThanOrEqual(width);
        await mobile.keyboard.press('Escape');
      }
      const writer = await browser.newContext({ hasTouch: true, isMobile: true });
      try {
        await selectInitialView(writer, 'off');
        const author = await writer.newPage();
        await signIn(author, r.url, r.keys.user);
        const thread = await r.request('/agent/chats', { client: 'web' }, r.keys.user);
        const dashboard = await r.request(
          '/dashboards',
          {
            name: 'Company count',
            program: 'root = Dashboard("Company count", [Metric("Total", 0)])',
          },
          r.keys.user,
        );
        for (const width of [320, 390]) {
          await author.setViewportSize({ width, height: width === 320 ? 568 : 844 });
          await author.goto(`${r.url}/app/dashboards`);
          await expect(author).toHaveURL(new RegExp(`/dashboards/${dashboard.id}$`));
          await adjacentTargets(
            author.getByRole('button', { name: 'Edit with agent' }),
            author.getByRole('link', { name: 'New dashboard' }),
          );
          await touchTarget(author.getByRole('button', { name: 'Dashboard: Company count' }));
          if (width === 390) await capture(author, 'dashboard-touch');
          await author.goto(`${r.url}/app/chat/${thread.id}`);
          await touchTarget(author.getByRole('link', { name: 'New chat' }));
          await touchTarget(author.getByRole('button', { name: 'Send', exact: true }));
          const deleteChat = author.getByRole('button', { name: 'Delete chat' });
          await touchTarget(deleteChat);
          await deleteChat.click();
          const dialog = author.getByRole('dialog', { name: 'Delete this chat?' });
          await adjacentTargets(
            dialog.getByRole('button', { name: 'Cancel' }),
            dialog.getByRole('button', { name: 'Delete chat' }),
          );
          await dialog.getByRole('button', { name: 'Cancel' }).click();
        }
      } finally {
        await writer.close();
      }
    } finally {
      await phone.close();
    }
  });
});

test.describe('customer preview reply drafts', () => {
  test.use({ agentFixture: true, voiceAgentFixture: true });

  test('keeps newer text and selection after reply, failure and remount', async ({
    page,
    retainer: r,
  }) => {
    const [type] = await r.owner<{ universal_id: string }[]>`
      select universal_id from object_types where name_singular = 'conversation'`;
    const draft = await r.request(
      '/builds',
      {
        feature: 'voice_agent',
        definition: {
          name: 'Help desk',
          language: 'English',
          instructions: 'Answer customer questions.',
          event: type?.universal_id,
          voice: { greeting: 'Hello, welcome to the help desk.' },
        },
      },
      r.keys.user,
    );
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}${draft.previewPath}`);
    const message = page.getByRole('textbox', { name: 'Message' });
    const release = signal();
    const received = signal();
    let attempts = 0;
    await page.route('**/v1/voice-agents/*/test', async (route) => {
      attempts++;
      if (attempts === 2) return route.abort();
      const response = await route.fetch();
      if (attempts === 1) {
        received.resolve();
        await release.promise;
      }
      await route.fulfill({ response });
    });
    await page.getByRole('button', { name: 'Chat with it' }).click();
    try {
      await message.fill('When are you open?');
      await message.press('ControlOrMeta+Enter');
      await received.promise;
      await message.fill('And tomorrow?');
      await mainLink(page, 'Home').click();
      await page.goBack();
      await expect(message).toHaveValue('And tomorrow?');
      await expect(page.getByRole('button', { name: 'Awaiting reply…' })).toBeDisabled();
      await message.focus();
      await selectDraftText(message, 2, 6);
    } finally {
      release.resolve();
    }
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
    await expect(message).toHaveValue('And tomorrow?');
    await expect(message).toBeFocused();
    expect(await selectionOf(message)).toEqual([2, 6]);
    await capture(page, 'preview-draft');
    await message.press('ControlOrMeta+Enter');
    await expect(page.getByRole('alert')).toContainText(
      'Couldn’t confirm the reply. Check the conversation before trying again.',
    );
    await expect(message).toHaveValue('And tomorrow?');
    await page.getByRole('checkbox', { name: 'Use a number on a record' }).check();
    const number = page.getByRole('textbox', { name: /Phone number with country code/ });
    await number.fill('+12025550137');
    await expect(message).toHaveValue('And tomorrow?');
    await mainLink(page, 'Home').click();
    await page.goBack();
    await expect(message).toHaveValue('And tomorrow?');
    await expect(number).toHaveValue('+12025550137');
    // The simulated agent has no matching customer for this number.
    await page.getByRole('checkbox', { name: 'Use a number on a record' }).uncheck();
    await expect(message).toHaveValue('And tomorrow?');
    await message.press('ControlOrMeta+Enter');
    await expect(message).toHaveValue('');
  });
});
