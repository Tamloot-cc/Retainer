import type { Page } from '@playwright/test';
import type { AgentDefinition } from '@retainer/shared';
import { newPhone } from '../test/helpers/agent-whatsapp.js';
import { call, finish, required } from '../test/helpers/agents.js';
import { expect, test } from './accounts-fixtures.js';
import { saveLanguage } from './localization-helpers.js';
import { captureState } from './state-audit-capture.js';

/** The agent screens (docs/specs/agents-rebuild-step-4.md §7), with Jobs off. */
test.use({ withMicrosoft: false, agentsFixture: true });

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
/** What only Agent view shows: IDs and the names of tools. */
async function plain(page: Page) {
  const text = await page.locator('main').innerText();
  expect(text).not.toMatch(UUID);
  expect(text).not.toMatch(
    /\b(email_send|whatsapp_send|upsert_record|query_records|email_reply)\b/,
  );
}

test('a member runs an agent from its page, Home and a record', async ({
  accounts,
  context,
  page,
}) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(8_000);
  const w = required(accounts.agentWorld);
  await accounts.signIn(context, w.ada);
  const phone = newPhone();
  const dana = await w.person(phone, 'Dana Levi');

  const [workspace] = await w.owner<{ slug: string }[]>`
    select slug from workspaces where id=${w.workspaceId}`;
  const app = `${accounts.url}/app/w/${required(workspace).slug}`;

  const [type] = await w.owner<{ id: string }[]>`
    select id from object_types where workspace_id=${w.workspaceId} and name_singular='person'`;
  const person = required(type).id;
  // A draft with everything a definition can say.
  const tools: AgentDefinition['tools'] = [
    'query_records',
    'web_search',
    'web_fetch',
    'get_record',
    'list_members',
    'list_views',
    'get_guide',
    'aggregate_records',
    'upsert_records',
    'upsert_record',
    'email_send',
    'email_reply',
    'whatsapp_send',
  ];
  const definition = w.definition({
    tools,
    channels: { ...w.definition().channels, whatsapp: { numberId: w.line.id }, phone: w.phone() },
    triggers: [
      { name: 'chats', on: { kind: 'whatsapp' }, do: { start: { goal: 'Answer them.' } } },
      {
        name: 'noon',
        on: { kind: 'schedule', cron: '0 12 * * 0' },
        do: { start: { goal: 'Look at the week.' } },
      },
      {
        name: 'added',
        on: { kind: 'record_change', objectTypeId: person, operation: 'create' },
        do: { start: { goal: 'Welcome them.' } },
      },
      { name: 'calls', on: { kind: 'phone' }, do: { start: { goal: 'Help the caller.' } } },
    ],
  });
  const { id, versionId } = await w.agents.create(w.caller, {
    name: 'Visit follow-up',
    description: 'Follows up with each patient after a visit, and stops once they book.',
    definition,
  });

  await page.goto(`${app}/`);
  await page.getByRole('link', { name: 'Agents', exact: true }).click();
  const list = page.getByRole('list', { name: 'Agents' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list).toContainText('Draft');
  await expect(page.getByRole('main').getByRole('link', { name: 'Automations' })).toBeVisible();
  await list.getByRole('link', { name: 'Visit follow-up' }).click();
  await expect(page).toHaveURL(new RegExp(`/agents/${id}`));
  await expect(page.getByLabel('Give it a task')).toHaveCount(0);

  // How it works at a glance, and each part leads to its setup.
  await expect(page.getByText('Follows up with each patient after a visit')).toBeVisible();
  const map = page.getByRole('region', { name: 'How it works' });
  await expect(map).toContainText('A WhatsApp message arrives');
  await expect(map).toContainText('And 1 more');
  await expect(map.getByRole('button', { name: /^Email/ })).toContainText('Writes and answers');
  await expect(map.getByRole('button', { name: /^WhatsApp/ })).toContainText('Answers');
  await expect(map).toContainText('Its work is done');
  await map.getByRole('button', { name: /^Phone/ }).click();
  await expect(page).toHaveURL(/tab=setup&section=phone/);
  await expect(page.getByText('Instructions for calls')).toBeVisible();
  await captureState(page, 'agents-setup-phone');
  await page.goBack();
  await map.getByRole('button', { name: /^Starts when/ }).click();
  await expect(page.getByText('When a record is added or changes')).toBeVisible();
  await expect(page.getByText('Someone calls')).toBeVisible();

  // A test shows what it would have done, on a page of its own.
  const tried = await w.agents.test(w.caller, id, {
    versionId: required(versionId),
    goal: 'Remind Dana.',
    about: dana,
    idempotencyKey: 'try',
  });
  if (tried.result !== 'started') throw new Error('expected a test');
  await w.run(tried.assignmentId, [
    call('email_send', { to: ['dana@example.com'], subject: 'Your visit', text: 'See you.' }),
    () => call('ask', { question: 'Offer Sunday?', options: ['Yes', 'No'] }),
  ]);
  await page.goto(`${app}/agents/${id}?assignment=${tried.assignmentId}`);
  await expect(page.getByText('Nothing was sent or saved.')).toBeVisible();
  await expect(page.getByText('See you.')).toBeVisible();
  await expect(page.getByText('Offer Sunday?').first()).toBeVisible();
  await expect(page.getByText('Held back')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Yes', exact: true })).toHaveCount(0);
  await plain(page);
  await captureState(page, 'agents-test');
  await page.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  // The test is in no list.
  await page
    .getByRole('region', { name: 'Assignment', exact: true })
    .getByRole('button', { name: 'Assignments' })
    .click();
  await expect(page.getByText('Nothing in progress')).toBeVisible();

  // A task given in words opens the work it started.
  await page.getByLabel('Give it a task').fill('Find a time for Dana.');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page).toHaveURL(/assignment=/);
  const given = required(new URL(page.url()).searchParams.get('assignment'));
  await w.run(given, [
    call('post_update', { text: 'Two appointment slots opened this week.' }),
    () => call('upsert_record', { object: 'person', id: dana, values: { jobTitle: 'Booked' } }),
    () => call('ask', { question: 'Offer Tuesday at ten?', options: ['Yes', 'No'] }),
  ]);

  // Another one whose email may or may not have been sent, and a chat.
  const unsure = await w.start(id, { goal: 'Remind Dana.', about: dana });
  w.mail.mode = 'lose';
  await w.run(unsure, [
    call('email_send', { to: ['dana@example.com'], subject: 'Your visit', text: 'See you soon.' }),
    () => call('wakeup_set', { inMinutes: 60, reason: 'See if Dana answered.' }),
    () => call('wait', { for: 'wakeup', note: 'Giving Dana an hour.' }),
  ]);
  w.mail.mode = 'accept';
  await w.write(phone, 'Is Tuesday free?');
  const earlier = [tried.assignmentId, given, unsure];
  const chat = required((await w.jobs(id)).find((job) => !earlier.includes(job.id))).id;
  await w.run(chat, [
    call('whatsapp_send', { to: phone, text: 'It is.' }),
    () => finish('Told Dana that Tuesday is free.'),
  ]);

  await page.goto(`${app}/agents/${id}`);
  await expect(page.getByText('Two appointment slots opened this week.')).toBeVisible();
  // Home asks the question with Jobs off, and the answer leaves no undo.
  await page.goto(`${app}/review`);
  await expect(page.getByText('Two appointment slots opened this week.')).toBeVisible();
  const group = page.locator('[data-review-group=jobQuestions]');
  await expect(group).toContainText('Offer Tuesday at ten?');
  await expect(group.getByRole('link', { name: 'Visit follow-up' })).toBeVisible();
  await plain(page);
  await captureState(page, 'agents-home');
  await group.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(group.getByRole('button', { name: 'Undo' })).toHaveCount(0);
  await expect
    .poll(async () => (await w.inbox(given)).filter(({ kind }) => kind === 'answer').length)
    .toBe(1);

  // Every page of the questions counts, and one answered elsewhere leaves by itself.
  const more = [];
  for (const question of ['Offer Wednesday?', 'Offer Thursday?']) {
    const asked = await w.start(id, { goal: 'Find another time.' });
    await w.run(asked, [call('ask', { question, options: ['Yes', 'No'] })]);
    more.push(asked);
  }
  await page.route(/\/v1\/assignments\?.*attention=mine/, (route) =>
    route.continue({ url: route.request().url().replace('limit=100', 'limit=1') }),
  );
  await page.goto(`${app}/review`);
  await expect(group).toContainText('Offer Wednesday?');
  await expect(group).toContainText('Offer Thursday?');
  const [elsewhere, stopped] = more.map(required);
  const { questions } = (await w.agents.getAssignment(w.caller, required(elsewhere))).openItems;
  await w.agents.answer(w.caller, required(elsewhere), required(questions[0]).id, {
    option: 'Yes',
  });
  await expect(group).not.toContainText('Offer Wednesday?', { timeout: 20_000 });
  await expect(group).toContainText('Offer Thursday?');
  await w.agents.stop(w.caller, required(stopped));
  await w.agents.stop(w.caller, required(elsewhere));

  // The page puts what needs someone first.
  await page.goto(`${app}/agents/${id}`);
  const needs = page.getByRole('list', { name: 'Needs someone' });
  await expect(needs.getByRole('listitem')).toHaveCount(1);
  await plain(page);
  await captureState(page, 'agents-assignments');
  await needs.getByRole('link', { name: 'Dana Levi' }).click();
  await expect(page.getByText('Did this happen?')).toBeVisible();
  await plain(page);
  await captureState(page, 'agents-assignment');
  await page.getByRole('button', { name: 'Not done', exact: true }).click();
  await expect(page.getByText('Did this happen?')).toHaveCount(0);
  await page.getByLabel('Send a message').fill('Try by phone.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Try by phone.')).toBeVisible();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);

  // Conversations open the thread and link to its work.
  await page.getByRole('button', { name: 'Conversations' }).click();
  await page.getByRole('link', { name: phone }).click();
  await expect(page.getByText('Is Tuesday free?')).toBeVisible();
  await expect(page.getByText('It is.')).toBeVisible();
  await plain(page);
  await captureState(page, 'agents-conversation');
  await page.getByRole('link', { name: 'Open the assignment' }).click();
  await expect(page.getByText('Told Dana that Tuesday is free.').first()).toBeVisible();

  // Setup, and back to an earlier version.
  await w.agents.saveVersion(w.caller, id, {
    definition: { ...definition, instructions: 'You only answer on WhatsApp.' },
  });
  // What could not be read is not said to be missing.
  const words = /\/v1\/agents\/capabilities/;
  await page.route(words, (route) => route.fulfill({ status: 500, json: {} }));
  await page.goto(`${app}/agents/${id}`);
  await page.getByRole('button', { name: 'Setup' }).click();
  const setup = page.getByRole('navigation', { name: 'Setup' });
  // An earlier version can be restored without them.
  await setup.getByRole('button', { name: 'Earlier versions' }).click();
  await expect(page.getByRole('button', { name: /^Restore/ }).first()).toBeEnabled();
  await setup.getByRole('button', { name: 'Phone' }).click();
  await expect(page.getByText('Couldn’t load the setup')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Its number is missing')).toHaveCount(0);
  await page.unroute(words);
  await page.getByRole('button', { name: /try again|retry/i }).click();
  await expect(page.getByText('Instructions for calls')).toBeVisible();
  await setup.getByRole('button', { name: 'Instructions' }).click();
  await expect(page.getByText('You only answer on WhatsApp.')).toBeVisible();
  await plain(page);
  await captureState(page, 'agents-setup');
  for (const [section, text] of [
    ['Starts and ends', 'A WhatsApp message arrives'],
    ['What the agent can do', 'Look through records'],
    ['What the agent can do', 'Search the web'],
    ['What the agent can do', 'Read a web page'],
    ['Limits', 'Messages it sends'],
    ['Email', 'Writes and answers'],
    ['WhatsApp', 'Answers'],
  ] as const) {
    await setup.getByRole('button', { name: section }).click();
    const part = page.getByRole('main').getByRole('region', { name: section });
    await expect(part).toContainText(text);
    await plain(page);
    await captureState(page, `agents-setup-${section.toLowerCase().replaceAll(' ', '-')}`);
  }
  // A phone shows the list, then the section in its place.
  await page.setViewportSize({ width: 390, height: 844 });
  const back = page.getByRole('button', { name: 'Setup' }).last();
  await back.click();
  await expect(setup.getByRole('button', { name: 'WhatsApp' })).toBeFocused();
  await setup.getByRole('button', { name: 'Earlier versions' }).click();
  await expect(setup).toBeHidden();
  await expect(back).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page
    .getByRole('button', { name: /^Restore/ })
    .first()
    .click();
  await setup.getByRole('button', { name: 'Instructions' }).click();
  await expect(page.getByText('You follow up with patients of the clinic.')).toBeVisible();

  // The record names the agent, and opens its work.
  await page.goto(`${app}/r/${dana}`);
  const about = page.getByRole('main').getByRole('list', { name: 'Agents' });
  await about.getByRole('link', { name: 'Visit follow-up' }).first().click();
  await expect(page).toHaveURL(new RegExp(`/agents/${id}\\?assignment=`));

  await page.goto(`${app}/agents/${id}`);
  await page.getByRole('button', { name: 'Change with chat' }).click();
  await expect(page.getByRole('complementary', { name: 'Visit follow-up chat' })).toBeVisible();
  await captureState(page, 'agents-change');
  await page.goto(`${app}/agents`);
  await page.getByRole('link', { name: 'New agent' }).click();
  await expect(page.getByRole('heading', { name: 'New agent' })).toBeVisible();
  await captureState(page, 'agents-new');
  await page.goto(`${app}/agents/${id}`);
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
  await expect(page.getByText('It does nothing until you resume.')).toBeVisible();
  await captureState(page, 'agents-paused');

  // What code can do is not known before its check, and is not said to be nothing.
  const coded = await w.agents.create(w.caller, {
    name: 'With code',
    description: 'Looks things up.',
    definition: w.definition({ code: 'export const tools = {};', tools: [], channels: {} }),
  });
  expect(coded.versionId).toBeNull();
  await page.goto(`${app}/agents/${coded.id}?tab=setup&section=can`);
  await expect(
    page.getByText('What its own code can do shows here once the check passes'),
  ).toBeVisible();
  await expect(page.getByText(/Only what every agent can/)).toHaveCount(0);

  await saveLanguage(accounts.owner, w.ada.email, 'he');
  for (const [name, path] of [
    ['list', '/agents'],
    ['assignments', `/agents/${id}`],
    ['assignment', `/agents/${id}?assignment=${given}`],
    ['setup', `/agents/${id}?tab=setup`],
    ['setup-starts', `/agents/${id}?tab=setup&section=starts`],
    ['setup-can', `/agents/${id}?tab=setup&section=can`],
  ] as const) {
    await page.goto(`${app}${path}`);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('main').getByText('Visit follow-up').first()).toBeVisible();
    await plain(page);
    if (name === 'setup-can') await expect(page.getByText('חיפוש ברשת').first()).toBeVisible();
    await captureState(page, `agents-he-${name}`);
  }
});

test('a member starts an agent from a record, and finds the work it already has', async ({
  accounts,
  context,
  page,
}) => {
  test.setTimeout(60_000);
  page.setDefaultTimeout(8_000);
  const w = required(accounts.agentWorld);
  await accounts.signIn(context, w.ada);
  const [workspace] = await w.owner<{ slug: string }[]>`
    select slug from workspaces where id=${w.workspaceId}`;
  const app = `${accounts.url}/app/w/${required(workspace).slug}`;
  const [type] = await w.owner<{ id: string }[]>`
    select id from object_types where workspace_id=${w.workspaceId} and name_singular='person'`;
  const label = 'Start follow-up';
  const { id } = await w.agent({
    recordAction: {
      objectTypeId: required(type).id,
      label,
      goal: 'Ask how the visit went, and offer the next one.',
    },
  });
  // Nobody has written to them, and no agent has worked on them.
  const dana = await w.person(newPhone(), 'Dana Levi');
  const noa = await w.person(newPhone(), 'Noa Bar');

  await page.goto(`${app}/r/${dana}`);
  await page.getByRole('button', { name: label }).click();
  const box = page.getByRole('dialog', { name: label });
  await expect(box).toContainText('Dana Levi');
  const goal = box.getByRole('textbox', { name: 'What to do' });
  await expect(goal).toHaveValue('Ask how the visit went, and offer the next one.');
  await captureState(page, 'agents-record-start');
  await goal.fill('Call before noon.');
  await box.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/agents/${id}\\?assignment=`));
  const work = required(new URL(page.url()).searchParams.get('assignment'));
  expect(await w.agents.getAssignment(w.caller, work)).toMatchObject({
    goal: 'Call before noon.',
    about: { id: dana },
  });

  // The same record again: nothing new starts, and the text can go to the open work.
  await page.goto(`${app}/r/${dana}`);
  await page.getByRole('button', { name: label }).click();
  await box.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(box).toContainText('already working on this');
  await captureState(page, 'agents-record-start-open');
  await box.getByRole('button', { name: 'Send message' }).click();
  await expect(page).toHaveURL(new RegExp(`assignment=${work}`));
  await expect.poll(async () => (await w.inbox(work)).length).toBe(2);

  await page.goto(`${app}/agents/${id}?tab=setup&section=starts`);
  await expect(page.getByText('Someone presses')).toBeVisible();
  await plain(page);

  await saveLanguage(accounts.owner, w.ada.email, 'he');
  await page.goto(`${app}/r/${noa}`);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page.getByRole('button', { name: label }).click();
  await expect(box).toContainText('Noa Bar');
  await captureState(page, 'agents-he-record-start');
});
