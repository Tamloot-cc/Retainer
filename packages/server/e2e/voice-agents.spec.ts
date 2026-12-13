import {
  assignCustomerNumber,
  setCustomerNumberWhatsApp,
} from '../src/operator/customer-numbers.js';
import { expect, test } from './fixtures.js';
import { refreshVisiblePage, signIn } from './helpers.js';

test.use({
  agentFixture: true,
  voiceAgentFixture: true,
  permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

test('tries the draft by typing and talking, then proposes and publishes it', async ({
  page,
  retainer,
}) => {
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

  await expect(page.getByRole('button', { name: 'Start test call' })).toBeEnabled();
  await page.getByRole('button', { name: 'Start test call' }).click();
  await expect(page.getByText('Call connected')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Chat with it' })).toBeDisabled();
  await page.getByRole('button', { name: 'End test call' }).click();
  await expect(page.getByRole('button', { name: 'Chat with it' })).toBeEnabled();

  await page.getByRole('button', { name: 'Save proposal', exact: true }).click();
  await page.getByRole('link', { name: 'Open voice agent' }).click();
  await expect(page.getByText('What a caller or sender can access')).toBeVisible();
  await expect(
    page.getByText(/dates and summaries of recent conversations with this agent/i),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Start test call' }).click();
  await expect(page.getByText('Call connected')).toBeVisible();
  const agentDetails = '**/v1/voice-agents/*';
  await page.route(agentDetails, (route) => route.abort());
  await refreshVisiblePage(page);
  await expect(page.getByText('Couldn’t refresh this voice agent')).toBeVisible();
  await expect(page.getByText('Call connected')).toBeVisible();
  await page.getByRole('button', { name: 'End test call' }).click();
  await page.unroute(agentDetails);
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('button', { name: 'Publish proposal' }).click();
  await expect(page.getByRole('heading', { name: 'Published version' })).toBeVisible();
  await expect(
    page.getByText('An operator can assign a phone number to this agent.'),
  ).toBeVisible();

  const [agent] = await retainer.owner<{ id: string; workspace_id: string }[]>`
    select id, workspace_id from voice_agents where name = 'Help desk'`;
  if (!agent) throw new Error('Published agent not found');
  const number = '+12025550137';
  await assignCustomerNumber(retainer.owner, {
    number,
    workspace: agent.workspace_id,
    agent: agent.id,
    providerId: `PN${'a'.repeat(32)}`,
    confirmWorkspace: agent.workspace_id,
  });
  await page.reload();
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
  for (const [index, status] of ['sent', 'sent', 'uncertain'].entries())
    await retainer.owner`insert into customer_messages
      (workspace_id, conversation_id, provider, provider_message_id, status, text, reply)
      values (${agent.workspace_id}, ${conversation?.id ?? null}, 'twilio',
        ${`SM${String(index).repeat(32)}`}, ${status}, 'When are you open?', 'Weekdays, 9 to 5.')`;
  await retainer.owner`insert into customer_action_calls
    (workspace_id, conversation_id, key, name, input, effect, result)
    values (${agent.workspace_id}, ${conversation?.id ?? null}, 'one', 'book', '{}', 'write', '{"outcome":"unknown"}')`;
  await page.reload();
  await expect(page.getByText('WhatsApp', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Add web link' }).click();
  const link = page.getByRole('link', { name: /\/call\// });
  await expect(link).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Conversations' })).toBeVisible();
  await expect(page.getByText(/uncertain/i).first()).toBeVisible();
  await expect(page.getByText('1 action outcome to check')).toBeVisible();
  const shots = process.env.RETAINER_SCREENSHOT_DIR;
  if (shots) await page.screenshot({ path: `${shots}/voice-agent-page.png`, fullPage: true });
  const href = await link.getAttribute('href');
  if (!href) throw new Error('Web link has no address');
  const conversations = '**/v1/customer-conversations?*';
  const conversationRow = page.getByText('1 action outcome to check');
  await page.route(conversations, (route) => route.abort());
  await refreshVisiblePage(page);
  await expect(page.getByText('Couldn’t refresh conversations')).toBeVisible();
  await expect(conversationRow).toBeVisible();
  await page.unroute(conversations);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Couldn’t refresh conversations')).toHaveCount(0);
  await expect(conversationRow).toBeVisible();

  await page.goto(`${retainer.url}/app/voice-agents`);
  const agentCard = page.getByRole('link', { name: /Help desk/ });
  await expect(agentCard).toBeVisible();
  const agentList = '**/v1/voice-agents';
  await page.route(agentList, (route) => route.abort());
  await refreshVisiblePage(page);
  await expect(page.getByText('Couldn’t refresh voice agents')).toBeVisible();
  await expect(agentCard).toBeVisible();
  await page.unroute(agentList);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Couldn’t refresh voice agents')).toHaveCount(0);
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
    await page.setViewportSize({ width: 320, height: 760 });
    await page.goto(`${r.url}${draft.previewPath}`);
    await expect(page.getByText('What a caller or sender can access')).toBeVisible();
    const more = page.getByRole('button', { name: 'Show full instructions' });
    await more.press('Enter');
    await expect(page.getByRole('button', { name: 'Show less' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await page.getByRole('button', { name: 'Show less' }).click();
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
    const publish = page.getByRole('button', { name: 'Publish agent' });
    const shots = process.env.RETAINER_SCREENSHOT_DIR;
    if (role === 'writer') {
      await expect(publish).toHaveCount(0);
      if (shots)
        await page.screenshot({ path: `${shots}/voice-draft-writer-phone.png`, fullPage: true });
      await page.getByRole('button', { name: 'Propose for approval' }).click();
      await page.getByRole('link', { name: 'Open voice agent' }).click();
      await expect(page.getByRole('heading', { name: 'Proposal' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Publish proposal' })).toHaveCount(0);
      return;
    }
    if (shots) {
      await more.blur();
      await page.evaluate("window.scrollTo(0,0); document.querySelector('main')?.scrollTo(0,0)");
      await page.screenshot({ path: `${shots}/voice-draft-phone.png`, fullPage: true });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.screenshot({ path: `${shots}/voice-draft-desktop.png`, fullPage: true });
      await page.setViewportSize({ width: 320, height: 760 });
    }
    await page.evaluate(() => {
      document.documentElement.dir = 'rtl';
    });
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
    if (shots)
      await page.screenshot({ path: `${shots}/voice-draft-phone-rtl.png`, fullPage: true });
    await publish.click();
    await expect(page.getByText('Agent published', { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText('Agent published', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Open voice agent' }).click();
    await expect(page.getByRole('heading', { name: 'Published version' })).toBeVisible();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeEnabled();
    await page
      .getByRole('navigation', { name: 'Breadcrumb' })
      .getByRole('link', { name: 'Voice agents' })
      .click();
    await expect(page.getByRole('link', { name: /Bookings.*Published/ })).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/voice-list-phone.png` });
    await page.getByRole('link', { name: 'New voice agent' }).click();
    await expect(page.getByRole('button', { name: 'Remove Voice agent skill' })).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/voice-chat-phone.png` });
  });
}

test('a failed publish leaves the exact saved proposal available for retry', async ({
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
  await page.route('**/voice-agents/*/publish', async (route) => {
    attempts.push(route.request().postDataJSON().proposalId);
    if (attempts.length === 1) return route.abort();
    await route.continue();
  });
  await page.getByRole('button', { name: 'Publish agent' }).click();
  await expect(page.getByText('Proposal saved')).toBeVisible();
  await expect(page.getByText('Agent published')).toHaveCount(0);
  await page.getByRole('link', { name: 'Open voice agent' }).click();
  await page.getByRole('button', { name: 'Publish proposal' }).click();
  await expect(page.getByRole('heading', { name: 'Published version' })).toBeVisible();
  expect(attempts).toEqual([expect.any(String), attempts[0]]);
});
