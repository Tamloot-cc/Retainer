import {
  assignCustomerNumber,
  setCustomerNumberWhatsApp,
} from '../src/operator/customer-numbers.js';
import { expect, test } from './fixtures.js';
import { refreshVisiblePage, signIn } from './helpers.js';
import { independentOfStructuredText } from './structured-text.js';

test.use({
  agentFixture: true,
  voiceAgentFixture: true,
  permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

test('tries the draft by typing and talking, then publishes it', async ({ page, retainer }) => {
  const [type] = await retainer.owner<{ universal_id: string }[]>`
    select universal_id from object_types where name_singular = 'conversation'`;
  const draft = await retainer.request(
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
    retainer.keys.user,
  );
  expect(draft.ok).toBe(true);
  await signIn(page, retainer.url, retainer.keys.user);
  await page.goto(`${retainer.url}${draft.previewPath}`);
  await page.getByRole('button', { name: 'Chat with it' }).click();
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('When are you open?');
  await message.press('Enter');
  await expect(message).toHaveValue('When are you open?\n');
  await message.press('ControlOrMeta+Enter');
  await expect(page.getByText('We are open on weekdays.', { exact: false })).toBeVisible();

  await page.getByRole('textbox', { name: 'Message' }).fill('And tomorrow?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('We are open on weekdays.', { exact: false })).toHaveCount(2);

  // It may leave a message unanswered, and the test chat says why.
  await page.getByRole('textbox', { name: 'Message' }).fill('Thanks!');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('No answer needed')).toBeVisible();
  await expect(page.getByText('They only said thanks.')).toBeVisible();
  if (process.env.RETAINER_SCREENSHOT_DIR)
    await page.screenshot({
      path: `${process.env.RETAINER_SCREENSHOT_DIR}/no-answer-preview.png`,
      fullPage: true,
    });

  await expect(page.getByRole('button', { name: 'Start test call' })).toBeEnabled();
  await page.getByRole('button', { name: 'Start test call' }).click();
  await expect(page.getByText('Call connected')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Chat with it' })).toBeDisabled();
  await page.getByRole('button', { name: 'End test call' }).click();
  await expect(page.getByRole('button', { name: 'Chat with it' })).toBeEnabled();

  await page.getByRole('link', { name: 'Open decision' }).click();
  await page.getByRole('button', { name: 'Turn on', exact: true }).click();
  await page.getByRole('link', { name: 'Open automation' }).click();
  const setup = async (section: string) => {
    await page.getByRole('button', { name: 'Setup', exact: true }).click();
    await page
      .getByRole('navigation', { name: 'Setup' })
      .getByRole('button', { name: section })
      .click();
  };
  await setup('Phone');
  await expect(page).toHaveURL(/section=phone/);
  const says = page.getByRole('region', { name: 'How it sounds' });
  await expect(says.getByText('“Hello, welcome to the help desk.”')).toBeVisible();
  const agentDetails = '**/v1/voice-agents/*';
  await page.route(agentDetails, (route) => route.abort());
  await refreshVisiblePage(page);
  await expect(page.getByText('Couldn’t load all of this automation')).toBeVisible();
  await page.unroute(agentDetails);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(says).toBeVisible();
  await expect(
    page.getByText('No number yet. Ask whoever runs Retainer for you to add one.'),
  ).toBeVisible();

  const [agent] = await retainer.owner<{ id: string; workspace_id: string }[]>`
    select id, workspace_id from voice_agents where name = 'Help desk'`;
  if (!agent) throw new Error('Published agent not found');
  const number = '+12025550137';
  await assignCustomerNumber(retainer.owner, {
    number,
    workspace: agent.workspace_id,
    providerId: `PN${'a'.repeat(32)}`,
    confirmWorkspace: agent.workspace_id,
  });
  await page.reload();
  // The number belongs to the workspace. An Admin chooses who answers it, and can undo that.
  const answer = async () => {
    await page.getByRole('button', { name: 'Another phone number' }).click();
    await page.getByRole('option', { name: number }).click();
    if (process.env.RETAINER_SCREENSHOT_DIR)
      await page.screenshot({ path: `${process.env.RETAINER_SCREENSHOT_DIR}/number-choose.png` });
    await page.getByRole('button', { name: 'Answer this number' }).click();
    await expect(page.getByRole('button', { name: 'Stop answering' })).toBeVisible();
  };
  await answer();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('button', { name: 'Stop answering' })).toHaveCount(0);
  await answer();
  await expect(page.getByRole('link', { name: number })).toHaveAttribute('href', `tel:${number}`);
  // WhatsApp, web links and the Conversations list (seeded, synthetic data).
  await setCustomerNumberWhatsApp(retainer.owner, number, true);
  const [line] = await retainer.owner<{ id: string }[]>`
    select l.id from voice_agent_lines l join customer_numbers n on n.id = l.number_id
    where n.number = ${number}`;
  const [conversation] = await retainer.owner<{ id: string }[]>`insert into customer_conversations
    (workspace_id, agent_id, version_id, line_id, channel, caller_number, status, outcome,
     admission_expires_at, deadline, started_at, ended_at, model, finish)
    select ${agent.workspace_id}, ${agent.id}, active_version_id, ${line?.id ?? null}, 'text',
      '+12025550123', 'ended', 'answered', now(), now(), now() - interval '70 minutes',
      now() - interval '5 minutes', '{}', '{"outcome":"answered","summary":"","transcript":[]}'
    from voice_agents where id = ${agent.id} returning id`;
  for (const [index, status] of ['sent', 'no_answer', 'uncertain'].entries())
    await retainer.owner`insert into customer_messages
      (workspace_id, conversation_id, provider, provider_message_id, status, text, reply, no_answer,
       received_at)
      values (${agent.workspace_id}, ${conversation?.id ?? null}, 'twilio',
        ${`SM${String(index).repeat(32)}`}, ${status},
        ${status === 'no_answer' ? 'Thanks!' : 'When are you open?'},
        ${status === 'no_answer' ? null : 'Weekdays, 9 to 5.'},
        ${status === 'no_answer' ? 'They only said thanks.' : null},
        now() - interval '1 hour' + ${index} * interval '1 minute')`;
  await retainer.owner`insert into customer_action_calls
    (workspace_id, conversation_id, key, name, input, effect, result)
    values (${agent.workspace_id}, ${conversation?.id ?? null}, 'one', 'book', '{}', 'write', '{"outcome":"unknown"}')`;
  await page.reload();
  await expect(page.getByText('WhatsApp', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Add web link' }).click();
  const link = page.getByRole('link', { name: /\/call\// });
  await expect(link).toBeVisible();
  const href = await link.getAttribute('href');
  if (!href) throw new Error('Web link has no address');
  const shots = process.env.RETAINER_SCREENSHOT_DIR;
  if (shots) await page.screenshot({ path: `${shots}/voice-agent-how.png`, fullPage: true });
  await page.getByRole('button', { name: /^Conversations/ }).click();
  await expect(page.getByText('WhatsApp received')).toBeVisible();
  await expect(page.getByText('Something to check')).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/voice-agent-page.png`, fullPage: true });
  const did = page.getByRole('button', { name: 'What it did' });
  await did.click();
  await page.getByRole('button', { name: /^No answer needed/ }).click();
  await expect(page.getByText('They only said thanks.')).toBeVisible();
  if (shots) {
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${shots}/no-answer-trace.png`, fullPage: true });
  }
  await did.click();
  const conversations = /\/v1\/automations\/[^/]+\/conversations/;
  const conversationRow = page.getByText('Something to check');
  await page.route(conversations, (route) => route.abort());
  await refreshVisiblePage(page);
  await expect(page.getByText('Couldn’t refresh the conversations')).toBeVisible();
  await expect(conversationRow).toBeVisible();
  await page.unroute(conversations);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Couldn’t refresh the conversations')).toHaveCount(0);
  await expect(conversationRow).toBeVisible();

  await page.goto(`${retainer.url}/app/automations`);
  const agentCard = page.getByRole('link', { name: /Help desk/ });
  await expect(agentCard).toBeVisible();
  const agentList = '**/v1/automations?**';
  await page.route(agentList, (route) => route.abort());
  await refreshVisiblePage(page);
  await expect(page.getByText('Couldn’t refresh automations')).toBeVisible();
  await expect(agentCard).toBeVisible();
  await page.unroute(agentList);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Couldn’t refresh automations')).toHaveCount(0);
  await expect(agentCard).toBeVisible();
  await page.context().addCookies([{ name: 'test-session', value: 'fixture', url: retainer.url }]);
  await page.route('https://challenges.cloudflare.com/turnstile/**', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `window.turnstile = {
        render(element, options) {
          const check = document.createElement('div');
          check.style.cssText = 'width:100%;min-width:300px;height:65px';
          check.setAttribute('aria-label', 'Browser check');
          element.append(check);
          queueMicrotask(() => options.callback('test-token'));
          return 'test';
        },
        reset() {},
        remove() {},
      };`,
    }),
  );
  const attempts = { GET: 0, POST: 0 };
  await page.route(/\/voice-agents\/lines\/[^/]+(?:\/start)?$/, async (route) => {
    const request = route.request();
    expect((await request.allHeaders()).cookie).toBeUndefined();
    const method = request.method() === 'POST' ? 'POST' : 'GET';
    if (++attempts[method] > 1) return route.continue();
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      headers: { 'retry-after': '1', 'x-retainer-maintenance': 'not-executed' },
      body: JSON.stringify({ error: { code: 'maintenance' } }),
    });
  });
  await page.setViewportSize({ width: 320, height: 760 });
  await page.goto(new URL(href, retainer.url).href);
  await expect(
    page.getByRole('status').filter({ hasText: 'Updating, back in a moment' }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Help desk' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Talk' })).toBeVisible();
  const check = await page.getByLabel('Browser check').boundingBox();
  if (!check) throw new Error('Missing browser check');
  expect(check.x + check.width).toBeLessThanOrEqual(312);
  expect(attempts.GET).toBe(2);
  if (shots) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({ path: `${shots}/public-call-page.png` });
  }
  await page.getByRole('button', { name: 'Talk' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Updating, back in a moment' }),
  ).toBeVisible();
  await expect(page.getByText('Call connected')).toBeVisible();
  expect(attempts.POST).toBe(2);
  await page.getByRole('button', { name: 'End call' }).click();

  const [previews] = await retainer.owner<{ logged: number }[]>`
    select count(*) filter (where event_id is not null)::int as logged from customer_conversations
    where preview_by is not null`;
  expect(previews?.logged).toBe(0);
});

for (const role of ['user', 'writer'] as const) {
  test(`voice draft on a phone offers the right action for ${role}`, async ({
    page,
    retainer: r,
  }) => {
    const [type] = await r.owner<
      { universal_id: string }[]
    >`select universal_id from object_types where name_singular='conversation'`;
    const draft = await r.request(
      '/builds',
      {
        feature: 'voice_agent',
        definition: {
          name: 'Bookings',
          language: 'English',
          instructions:
            'Start by asking what day works. Offer two available times and let the caller choose. Repeat the date and time before booking. If neither time works, ask about another day. Close by telling the caller how to reschedule their visit.',
          event: type?.universal_id,
          voice: { greeting: 'How can I help?' },
        },
      },
      r.keys[role],
    );
    await signIn(page, r.url, r.keys[role]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${r.url}${draft.previewPath}`);
    await expect(page.getByText('What a caller can reach')).toBeVisible();
    await independentOfStructuredText(
      page,
      '**/v1/builds/*',
      page.getByRole('region', { name: 'What a caller can reach' }),
    );
    const more = page.getByRole('button', { name: 'Show all' });
    await more.press('Enter');
    await expect(page.getByRole('button', { name: 'Show less' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await page.getByRole('button', { name: 'Show less' }).click();
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
    await page.getByRole('link', { name: 'Open decision' }).click();
    const publish = page.getByRole('button', { name: 'Turn on', exact: true });
    const shots = process.env.RETAINER_SCREENSHOT_DIR;
    if (shots) await more.blur();
    if (role === 'writer') {
      await expect(publish).toBeEnabled();
      if (shots)
        await page.screenshot({ path: `${shots}/voice-draft-writer-phone.png`, fullPage: true });
      await publish.click();
      await expect(page.getByText('Voice published', { exact: true })).toBeVisible();
      const [agent] = await r.owner<{ id: string; active_version_id: string }[]>`
        select id,active_version_id from voice_agents where name='Bookings'`;
      if (!agent) throw new Error('Missing the published Voice.');
      const edit = await r.request(
        '/builds',
        {
          feature: 'voice_agent',
          target: { id: agent.id, expectedVersionId: agent.active_version_id },
          definition: {
            name: 'Bookings',
            language: 'English',
            instructions: 'Ask for a suitable callback time.',
            event: type?.universal_id,
            voice: { greeting: 'Hello, reception here. How can I help?' },
          },
        },
        r.keys[role],
      );
      await page.goto(`${r.url}${edit.previewPath}`);
      await page.getByRole('link', { name: 'Open decision' }).click();
      await expect(page.getByRole('button', { name: 'Apply changes', exact: true })).toBeVisible();
      if (shots) await page.screenshot({ path: `${shots}/voice-edit-phone.png`, fullPage: true });
      await page.getByRole('button', { name: 'Apply changes', exact: true }).click();
      await expect(page.getByText('Voice published', { exact: true })).toBeVisible();
      return;
    }
    if (shots) {
      await page.evaluate("window.scrollTo(0,0); document.querySelector('main')?.scrollTo(0,0)");
      await page.screenshot({ path: `${shots}/voice-draft-phone.png`, fullPage: true });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.screenshot({ path: `${shots}/voice-draft-desktop.png`, fullPage: true });
      await page.setViewportSize({ width: 320, height: 760 });
    }
    await page.evaluate("document.documentElement.dir = 'rtl'");
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
    if (shots)
      await page.screenshot({ path: `${shots}/voice-draft-phone-rtl.png`, fullPage: true });
    await publish.click();
    await expect(page.getByText('Voice published', { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText('Voice published', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Open automation' }).click();
    await expect(page.getByRole('button', { name: 'Setup', exact: true })).toBeVisible();
    // Pausing says what stops, and how to take it back.
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page
      .getByRole('dialog', { name: /^Pause / })
      .getByRole('button', { name: 'Pause', exact: true })
      .click();
    await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeEnabled();
    if (shots) await page.screenshot({ path: `${shots}/voice-paused-phone.png`, fullPage: true });
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeEnabled();
    await page
      .getByRole('navigation', { name: 'Breadcrumb' })
      .getByRole('link', { name: 'Automations' })
      .click();
    const bookings = page
      .getByRole('list', { name: 'Needs you' })
      .getByRole('listitem')
      .filter({ has: page.getByRole('heading', { name: /^Bookings/ }) });
    await expect(bookings.getByText('Assign a line')).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/voice-list-phone.png` });
    await page.getByRole('link', { name: 'New automation' }).last().click();
    await expect(page.getByRole('button', { name: 'Remove Automation skill' })).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/voice-chat-phone.png` });
  });
}

test('a failed publish leaves the same review available for retry', async ({
  page,
  retainer: r,
}) => {
  const [type] = await r.owner<
    { universal_id: string }[]
  >`select universal_id from object_types where name_singular='conversation'`;
  const draft = await r.request(
    '/builds',
    {
      feature: 'voice_agent',
      definition: {
        name: 'Support',
        language: 'English',
        instructions: 'Help callers.',
        event: type?.universal_id,
        voice: { greeting: 'Hello.' },
      },
    },
    r.keys.user,
  );
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}${draft.previewPath}`);
  const attempts: string[] = [];
  await page.route('**/v1/builds/*/keep', async (route) => {
    attempts.push(route.request().url());
    if (attempts.length === 1) return route.abort();
    await route.continue();
  });
  await page.getByRole('link', { name: 'Open decision' }).click();
  const publish = page.getByRole('button', { name: 'Turn on', exact: true });
  await publish.click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByText('Voice published')).toHaveCount(0);
  await publish.click();
  await expect(page.getByText('Voice published', { exact: true })).toBeVisible();
  expect(attempts).toEqual([expect.any(String), attempts[0]]);
});

test('shows what the agent knew, said and did in a call', async ({ page, retainer: r }) => {
  const [type] = await r.owner<
    { universal_id: string }[]
  >`select universal_id from object_types where name_singular='conversation'`;
  const draft = await r.request(
    '/builds',
    {
      feature: 'voice_agent',
      definition: {
        name: 'מרפאת השרון',
        language: 'Hebrew',
        instructions: 'קובעים תורים לייעוץ ראשון.',
        event: type?.universal_id,
        voice: { greeting: 'שלום, מרפאת השרון.' },
      },
    },
    r.keys.user,
  );
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}${draft.previewPath}`);
  await page.getByRole('link', { name: 'Open decision' }).click();
  await page.getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect(page.getByText('Voice published', { exact: true })).toBeVisible();
  const [agent] = await r.owner<{ id: string; workspace_id: string }[]>`
    select id, workspace_id from voice_agents where name = 'מרפאת השרון'`;
  if (!agent) throw new Error('Published agent not found');

  const start = Date.now() - 10 * 60_000;
  const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
  const finish = {
    outcome: 'answered',
    summary: 'דנה ביקשה לקבוע תור.',
    transcript: [
      { role: 'agent', text: 'שלום, מרפאת השרון.', at: at(0), endedAt: at(2) },
      { role: 'customer', text: 'אני רוצה לקבוע תור.', at: at(3), endedAt: at(5) },
      { role: 'agent', text: 'רגע, אני בודקת.', at: at(5.5), endedAt: at(7) },
      { role: 'customer', text: 'טוב, תודה.', at: at(8), endedAt: at(9) },
      { role: 'agent', text: 'קבעתי לך ליום ראשון בעשר.', at: at(15.2), endedAt: at(18) },
    ],
    trace: [
      {
        type: 'handoff',
        id: 'h1',
        at: at(5.6),
        endedAt: at(7.6),
        state: 'completed',
        text: 'לשאול מה השם.',
      },
      {
        type: 'handoff',
        id: 'h2',
        at: at(9.5),
        endedAt: at(14),
        state: 'completed',
        text: 'התור נשמר.',
      },
      {
        type: 'action',
        key: 'one',
        name: 'book_visit',
        handoff: 'h2',
        at: at(10),
        endedAt: at(13),
        outcome: 'done',
      },
      {
        type: 'action',
        key: 'two',
        name: 'leave_message',
        at: at(61),
        endedAt: at(62),
        outcome: 'done',
        afterCall: true,
      },
    ],
  };
  const brief = [
    { record: 'r1', type: 'person', created: false },
    { record: 'r1', fields: { name: { first: 'דנה', last: 'לוי' } } },
    { date: 'Thursday 2026-12-10 09:30', summary: 'דנה ביקשה לדחות את התור.' },
  ];
  // One call ended with an event. The other failed before it got one.
  const event = await r.request('/events', {
    type: 'conversation',
    channel: 'phone',
    occurredAt: at(0),
    title: 'מרפאת השרון',
    summary: finish.summary,
  });
  for (const [status, outcome, eventId] of [
    ['logged', 'answered', event.id],
    ['log_failed', 'failed', null],
  ] as const) {
    const [conversation] = await r.owner<{ id: string }[]>`insert into customer_conversations
      (workspace_id, agent_id, version_id, channel, caller_number, status, outcome, brief, event_id,
       admission_expires_at, deadline, created_at, started_at, ended_at, model, finish)
      select ${agent.workspace_id}, ${agent.id}, active_version_id, 'voice', '+972501234567',
        ${status}, ${outcome}, ${r.owner.json(brief)}, ${eventId}, now(), now(), ${at(-1)}, ${at(0)},
        ${at(60)}, '{}', ${r.owner.json({ ...finish, outcome })}
      from voice_agents where id = ${agent.id} returning id`;
    for (const [key, name, input, result] of [
      [
        'one',
        'book_visit',
        { patient_name: 'דנה לוי' },
        { outcome: 'done', output: { slot: 's1' } },
      ],
      ['two', 'leave_message', { message: 'להתקשר לדנה מחר' }, { outcome: 'done' }],
    ] as const)
      await r.owner`insert into customer_action_calls
        (workspace_id, conversation_id, key, name, input, effect, result)
        values (${agent.workspace_id}, ${conversation?.id ?? null}, ${key}, ${name},
          ${r.owner.json(input)}, 'write', ${r.owner.json(result)})`;
  }

  // The event page shows the full text itself, so the timeline keeps each line to one row.
  await r.owner`insert into event_bodies (workspace_id, event_id, occurred_at, body, search)
    values (${agent.workspace_id}, ${event.id}, ${at(0)},
      ${finish.transcript.map(({ role, text }) => `${role}: ${text}`).join('\n')}, '')`;

  const read: string[] = [];
  page.on('request', (request) => {
    if (/\/customer-conversations\/[^/?]+$/.test(request.url())) read.push(request.url());
  });
  const steps = page.getByRole('list', { name: 'What happened, in order' });
  const open = page.getByRole('button', { name: 'What the agent did' });
  const did = page.getByRole('button', { name: 'What it did' });
  const shots = process.env.RETAINER_SCREENSHOT_DIR;

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${r.url}/app/voice-agents/${agent.id}`);
  await expect(page.getByRole('link', { name: 'Open call' })).toBeVisible();
  await expect(page.getByText(/^Called in, 1 minute/)).toBeVisible();
  await expect(did).toHaveCount(2);
  expect(read).toHaveLength(0);
  await page
    .getByRole('listitem')
    .filter({ hasText: 'The call failed' })
    .getByRole('button', { name: 'What it did' })
    .click();
  await expect(steps.getByText('Handed off, no action ran')).toBeVisible();
  await expect(steps.getByText('6.2 s wait for a reply')).toBeVisible();
  await expect(page.getByText(finish.summary).first()).toBeVisible();
  expect(read).toHaveLength(1);

  if (shots) await page.screenshot({ path: `${shots}/voice-trace-list.png`, fullPage: true });

  await page.getByRole('link', { name: 'Open call' }).click();
  // The list has one per call; the conversation's own page has one.
  await expect(open).toHaveCount(1);
  await open.focus();
  await page.keyboard.press('Enter');
  await expect(steps.getByText('Handed off to the backend')).toBeVisible();
  await page.getByRole('button', { name: 'What it knew at the start' }).click();
  await expect(page.getByText('דנה לוי')).toBeVisible();
  await expect(page.getByText('דנה ביקשה לדחות את התור.')).toBeVisible();
  await steps.getByRole('button', { name: /^Book visit/ }).click();
  await expect(steps.getByText('Patient name')).toBeVisible();
  await steps.getByRole('button', { name: /^Leave message.*After the call/ }).click();
  await expect(steps.getByText(/did not save it, so it was saved/)).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/voice-trace-event.png`, fullPage: true });

  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 320, height: 760 });
  await expect(steps).toBeVisible();
  expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
  if (shots) await page.screenshot({ path: `${shots}/voice-trace-phone.png`, fullPage: true });
});

test('phone agent proposal renders identically when its disclosure text changes', async ({
  page,
  retainer: r,
}) => {
  const [type] = await r.owner<
    { universal_id: string }[]
  >`select universal_id from object_types where name_singular='conversation'`;
  const draft = await r.request(
    '/builds',
    {
      feature: 'voice_agent',
      definition: {
        name: 'Review reception',
        language: 'English',
        instructions: 'Answer questions.',
        event: type?.universal_id,
        voice: { greeting: 'Hello.' },
      },
    },
    r.keys.user,
  );
  await signIn(page, r.url, r.keys.user);
  const response = await page.request.post(`${r.url}/v1/builds/${draft.draftId}/keep`, {
    headers: { origin: r.url, 'x-retainer-client': 'web' },
    data: { action: 'propose' },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const saved = await response.json();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${r.url}/app/voice-agents/${saved.savedId}?proposal=${saved.revision}`);
  const disclosure = page.getByRole('region', { name: 'What a caller can reach' });
  await expect(disclosure).toBeVisible();
  await independentOfStructuredText(page, '**/v1/voice-agents/*', disclosure);
  await page.evaluate("document.documentElement.dir = 'rtl'");
  expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
  if (process.env.RETAINER_SCREENSHOT_DIR)
    await page.screenshot({
      path: `${process.env.RETAINER_SCREENSHOT_DIR}/voice-proposal-rtl-phone.png`,
      fullPage: true,
    });
  await page.getByRole('link', { name: 'Open decision' }).click();
  await page.getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect(page.getByText('Applied. The automation is on.')).toBeVisible();
});
