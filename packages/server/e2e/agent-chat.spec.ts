import { expect, test } from './fixtures.js';
import { signIn, submitKey } from './helpers.js';
import { chooseKeyLanguage } from './localization-helpers.js';

const chatLink = (page: import('@playwright/test').Page) =>
  page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Chat' });

test('Chat is absent from navigation and direct access when the agent is unavailable', async ({
  page,
  retainer,
}) => {
  await signIn(page, retainer.url, retainer.keys.user);
  await expect(chatLink(page)).toHaveCount(0);
  await page.goto(`${retainer.url}/app/chat`);
  await expect(page.getByRole('heading', { name: 'Chat is unavailable' })).toBeVisible();
});

test.describe('with the agent', () => {
  test.use({ agentFixture: true });

  test.describe('on a phone', () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

    test('renders editable fields at the font size that prevents iOS focus zoom', async ({
      page,
      retainer: r,
    }) => {
      await page.goto(`${r.url}/app/`);
      await expect(page.getByLabel('Personal API key')).toHaveCSS('font-size', '16px');
      await submitKey(page, r.keys.user);
      await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
      await page.goto(`${r.url}/app/chat`);
      await expect(page.getByRole('textbox', { name: 'Message' })).toHaveCSS('font-size', '16px');
    });
  });

  test('asks a question, watches the agent search and answer, and finds it saved after a reload', async ({
    page,
    retainer: r,
  }) => {
    await r.request('/objects/company/records', { values: { name: 'Acme Robotics' } });
    r.anthropic?.enqueue(
      {
        blocks: [{ type: 'tool_use', id: 'toolu_1', name: 'search', input: { query: 'Acme' } }],
        stopReason: 'tool_use',
      },
      {
        blocks: [{ type: 'text', text: 'Acme Robotics is a **company** in your workspace.' }],
        stopReason: 'end_turn',
      },
    );
    await signIn(page, r.url, r.keys.user);
    await chatLink(page).click();
    await expect(page.getByRole('heading', { name: 'Chat', exact: true })).toBeVisible();
    await page.getByRole('textbox', { name: 'Message' }).fill('What do we know about Acme?');
    await page.getByRole('button', { name: 'Send', exact: true }).click();

    const messages = page.getByRole('region', { name: 'Messages' });
    await expect(messages.getByText('What do we know about Acme?')).toBeVisible();
    await expect(messages.getByText('Searched for “Acme”')).toBeVisible();
    await expect(messages.getByText('Acme Robotics is a')).toBeVisible();
    await expect(messages.locator('strong', { hasText: 'company' })).toBeVisible();
    // The model got exactly the person's text, with the server's context first.
    const first = r.anthropic?.requests[0]?.body as { messages: { content: unknown }[] };
    expect(JSON.stringify(first.messages.at(-1))).toContain('What do we know about Acme?');

    // Saved: a reload reads the chat back from the agent's store.
    await page.reload();
    await expect(messages.getByText('What do we know about Acme?')).toBeVisible();
    await expect(messages.getByText('Searched for “Acme”')).toBeVisible();
    await expect(messages.getByText('Acme Robotics is a')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'What do we know about Acme?' })).toBeVisible();

    // Listed, then deleted.
    await chatLink(page).click();
    await page.getByRole('link', { name: /What do we know about Acme\?/ }).click();
    await page.getByRole('button', { name: 'Delete chat' }).click();
    await page
      .getByRole('dialog', { name: 'Delete this chat?' })
      .getByRole('button', { name: 'Delete chat' })
      .click();
    await expect(page.getByText('No chats yet')).toBeVisible();
  });

  test('offers suggested replies for the latest question and sends a choice as a message', async ({
    page,
    retainer: r,
  }) => {
    r.anthropic?.enqueue(
      {
        blocks: [
          {
            type: 'text',
            text: 'Did you mean Acme Labs or Acme Holdings?\n<!--retainer-replies:["Acme Labs","Acme Holdings"]-->',
          },
        ],
        stopReason: 'end_turn',
      },
      { blocks: [{ type: 'text', text: 'I’ll look up Acme Labs.' }], stopReason: 'end_turn' },
    );
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/chat`);
    const input = page.getByRole('textbox', { name: 'Message' });
    await input.fill('Look up Acme.');
    const refreshed = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        /\/v1\/agent\/chats\/[^/]+$/.test(new URL(response.url()).pathname) &&
        response.ok() &&
        response.json().then((body) => body.messages?.at(-1)?.role === 'assistant'),
    );
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const saved = await (await refreshed).json();
    expect(JSON.stringify(saved.messages)).not.toContain('retainer-replies');
    expect(JSON.stringify(r.anthropic?.requests[0]?.body.system)).toContain('retainer-replies');

    const replies = page.getByRole('list', { name: 'Suggested replies' });
    await expect(replies.getByRole('button')).toHaveText(['Acme Labs', 'Acme Holdings']);
    await input.fill('I meant something else');
    await expect(replies).toHaveCount(0);
    await expect(input).toHaveValue('I meant something else');
    await input.clear();
    await replies.getByRole('button', { name: 'Acme Labs' }).press('Enter');
    await expect(
      page.getByRole('region', { name: 'Messages' }).getByText('Acme Labs', { exact: true }),
    ).toBeVisible();
    await expect(page.getByText('I’ll look up Acme Labs.')).toBeVisible();
    await expect(replies).toHaveCount(0);
    expect(r.anthropic?.requests).toHaveLength(2);

    await page.reload();
    await expect(page.getByText('Did you mean Acme Labs or Acme Holdings?')).toBeVisible();
    await expect(replies).toHaveCount(0);
  });

  test('does not offer suggested replies from a cut-short answer', async ({
    page,
    retainer: r,
  }) => {
    r.anthropic?.enqueue({
      blocks: [
        {
          type: 'text',
          text: 'Continue?\n<!--retainer-replies:["Yes","No"]-->',
        },
      ],
      stopReason: 'max_tokens',
    });
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/chat`);
    await page.getByRole('textbox', { name: 'Message' }).fill('Do we have more records?');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Suggested replies' })).toHaveCount(0);
  });

  test('reopens a long reply at its question and can jump to the end', async ({
    page,
    retainer: r,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const question = 'Walk me through the company history.';
    const paragraphs = Array.from({ length: 60 }, (_, i) => `Company milestone number ${i + 1}.`);
    r.anthropic?.enqueue({
      blocks: [{ type: 'text', text: paragraphs.join('\n\n') }],
      stopReason: 'end_turn',
    });
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/chat`);
    await page.getByRole('textbox', { name: 'Message' }).fill(question);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const messages = page.getByRole('region', { name: 'Messages' });
    const end = messages.getByText('Company milestone number 60.');
    await expect(end).toBeAttached();
    const id = new URL(page.url()).pathname.split('/').at(-1);
    await expect
      .poll(async () => (await r.request(`/agent/chats/${id}`, undefined, r.keys.user)).running)
      .toBe(false);
    await page.reload();
    await expect(messages.getByText(question)).toBeInViewport();
    await expect(end).not.toBeInViewport();
    await page.getByRole('button', { name: 'Scroll to the latest message' }).click();
    await expect(end).toBeInViewport();
  });

  test('reads right to left in Hebrew, with English names in the text', async ({
    page,
    retainer: r,
  }, info) => {
    r.anthropic?.enqueue(
      {
        blocks: [{ type: 'tool_use', id: 'toolu_1', name: 'search', input: { query: 'Acme' } }],
        stopReason: 'tool_use',
      },
      {
        blocks: [
          {
            type: 'text',
            text: [
              'WhatsApp מחובר לסוכן, והנה הלקוחות:',
              '',
              '1. דנה לוי',
              '2. Acme Robotics',
              '',
              '| שם | סטטוס |',
              '| --- | --- |',
              '| דנה לוי | פעילה |',
              '| Acme Robotics | On hold. |',
            ].join('\n'),
          },
        ],
        stopReason: 'end_turn',
      },
    );
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/chat`);
    await chooseKeyLanguage(page, 'he');
    await page.getByRole('textbox', { name: 'הודעה' }).fill('WhatsApp מחובר?');
    await page.getByRole('button', { name: 'שליחה', exact: true }).click();
    const table = page.getByRole('table');
    await expect(table).toHaveCSS('direction', 'rtl');
    await expect(page.getByText('WhatsApp מחובר?').last()).toHaveCSS('direction', 'rtl');
    const answer = page.getByText('WhatsApp מחובר לסוכן');
    await expect(answer).toHaveCSS('direction', 'rtl');
    // The first column is on the right, and list numbers sit inside the answer's right edge.
    const first = await table.getByRole('columnheader', { name: 'שם' }).boundingBox();
    const second = await table.getByRole('columnheader', { name: 'סטטוס' }).boundingBox();
    expect(first?.x).toBeGreaterThan(second?.x ?? Number.POSITIVE_INFINITY);
    const edge = (box: { x: number; width: number } | null) => (box ? box.x + box.width : 0);
    expect(
      edge(await page.getByRole('listitem').filter({ hasText: 'דנה לוי' }).boundingBox()),
    ).toBeLessThan(edge(await answer.boundingBox()) - 10);
    const step = page.getByRole('button', { name: /Acme/ }).first();
    await step.click();
    await page.mouse.move(0, 0);
    const path = info.outputPath('chat-hebrew.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach('chat-hebrew', { path, contentType: 'image/png' });
  });

  test('scrolls a wide Markdown table inside a narrow chat', async ({ page, retainer: r }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    r.anthropic?.enqueue({
      blocks: [
        {
          type: 'text',
          text: [
            'Here are the companies in the demo workspace.',
            '',
            '| Company | Estimated revenue | Business stage | Headquarters | Next step |',
            '| --- | --- | --- | --- | --- |',
            '| Northstar Labs | $1.8M | Growth | Boston | Review the pilot |',
            '| Cedar Works | $920K | Early stage | Portland | Schedule a call |',
            '| Juniper Systems | — | Early stage | Denver | Confirm revenue |',
            '',
            '- Revenue is unavailable for Juniper Systems.',
          ].join('\n'),
        },
      ],
      stopReason: 'end_turn',
    });
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/chat`);
    await page.getByRole('textbox', { name: 'Message' }).fill('Compare the demo companies.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();

    const messages = page.getByRole('region', { name: 'Messages' });
    const region = messages.getByRole('region', { name: 'Markdown table' });
    await expect(region.getByRole('columnheader', { name: 'Next step' })).toBeVisible();
    await expect(messages.getByText('Revenue is unavailable for Juniper Systems.')).toBeVisible();
    // Layout can settle after the text is visible: poll the measurements.
    await expect.poll(() => region.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await expect.poll(() => page.locator('html').evaluate((el) => el.scrollWidth)).toBe(390);
    // Check keyboard scrolling after the stored answer has replaced the
    // streaming one. Reconciliation can remount the focusable region.
    const id = new URL(page.url()).pathname.split('/').at(-1);
    await expect
      .poll(async () => (await r.request(`/agent/chats/${id}`, undefined, r.keys.user)).running)
      .toBe(false);
    await page.reload();
    await expect(region.getByRole('columnheader', { name: 'Next step' })).toBeVisible();
    await region.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => region.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  });

  test('groups repeated writes and shows how many bulk items failed', async ({
    page,
    retainer: r,
  }) => {
    const companies = ['Maple Workshop', 'Juniper Labs', 'Cedar Studio'];
    r.anthropic?.enqueue(
      {
        blocks: companies.map((name, i) => ({
          type: 'tool_use' as const,
          id: `toolu_${i}`,
          name: 'upsert_record',
          input: { object: 'company', values: { name } },
        })),
        stopReason: 'tool_use',
      },
      {
        blocks: [
          {
            type: 'tool_use',
            id: 'toolu_bulk',
            name: 'upsert_records',
            input: {
              items: [
                {
                  object: 'company',
                  values: { name: 'Birch Design' },
                  idempotencyKey: 'demo-birch',
                },
                { object: 'company', match: { name: 'Missing Company' } },
              ],
            },
          },
        ],
        stopReason: 'tool_use',
      },
      {
        blocks: [{ type: 'text', text: 'I saved four companies. One update failed.' }],
        stopReason: 'end_turn',
      },
    );
    await signIn(page, r.url, r.keys.user);
    await chatLink(page).click();
    await page.getByRole('textbox', { name: 'Message' }).fill('Save the companies from my notes.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();

    const messages = page.getByRole('region', { name: 'Messages' });
    await expect(messages.getByText('I saved four companies. One update failed.')).toBeVisible();
    // Once the answer starts, the steps fold into one line saying what the agent did.
    const steps = messages.getByRole('button', { name: /Saved 4 records\s*4 steps/ });
    const group = messages.getByText('Saved 3 records', { exact: true });
    const calls = messages.getByText('Saved a record', { exact: true });
    await expect(steps).toBeVisible();
    await expect(group).toBeHidden();
    // Exercise the saved trace after the streamed messages are reconciled.
    const id = new URL(page.url()).pathname.split('/').at(-1);
    await expect
      .poll(async () => (await r.request(`/agent/chats/${id}`, undefined, r.keys.user)).running)
      .toBe(false);
    await page.reload();
    await expect(steps).toBeVisible();
    await expect(steps).toHaveAttribute('aria-expanded', 'false');

    // Opened, repeated writes are one line, and the bulk write says how many failed.
    await steps.click();
    await expect(group).toBeVisible();
    await expect(messages.getByText('Saved 1 record, 1 failed')).toBeVisible();
    await expect(calls.first()).toBeHidden();
    await messages.getByRole('button', { name: 'Saved 3 records', exact: true }).press('Space');
    await expect(calls).toHaveCount(3);
    for (const call of await calls.all()) await expect(call).toBeVisible();
    await calls.first().click();
    await expect(messages.getByText('Maple Workshop', { exact: false }).first()).toBeVisible();

    await page.reload();
    await expect(steps).toBeVisible();
    await expect(group).toBeHidden();
  });

  test('stops a turn that is taking long', async ({ page, retainer: r }) => {
    r.anthropic?.enqueue({
      blocks: [{ type: 'text', text: 'This answer never arrives.' }],
      stopReason: 'end_turn',
      delayMs: 20_000,
    });
    await signIn(page, r.url, r.keys.user);
    await chatLink(page).click();
    await page.getByRole('textbox', { name: 'Message' }).fill('Take your time');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status').getByText('Thinking…')).toBeVisible();
    await page.getByRole('button', { name: 'Stop' }).click();
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
    // The server stopped the turn too: the runtime noticed the cancel and closed it.
    const id = new URL(page.url()).pathname.split('/').at(-1);
    await expect
      .poll(async () => (await r.request(`/agent/chats/${id}`, undefined, r.keys.user)).running)
      .toBe(false);
    await expect(page.getByText('This answer never arrives.')).toHaveCount(0);
  });
});
