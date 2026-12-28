import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';
import { chooseKeyLanguage } from './localization-helpers.js';

const shots = process.env.RETAINER_PAGES_SHOTS;
const HTML =
  '<!doctype html><meta name="viewport" content="width=device-width"><h1>Before your visit</h1><button>Send</button>';

test.use({ agentFixture: true, pagesFixture: true, workspaceTemplate: 'clinic' });

test('a person asks the chat for a page, then changes it beside the page', async ({
  page,
  retainer: r,
}) => {
  test.slow();
  page.setDefaultTimeout(10_000);
  const use = (name: string, input: unknown) => ({
    blocks: [{ type: 'tool_use' as const, id: `toolu_${crypto.randomUUID()}`, name, input }],
    stopReason: 'tool_use' as const,
  });
  const say = (text: string) => ({
    blocks: [{ type: 'text' as const, text }],
    stopReason: 'end_turn' as const,
  });
  await signIn(page, r.url, r.keys.user);
  await page.getByRole('link', { name: 'Pages', exact: true }).click();
  await page.getByRole('link', { name: 'New page' }).click();
  await expect(page.getByRole('button', { name: 'Remove Page skill' })).toBeVisible();

  r.anthropic?.enqueue(use('save_page', { title: 'Before your visit', html: HTML }), say('Done.'));
  await page.getByRole('textbox', { name: 'Message' }).fill('A page patients read first');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const messages = page.getByRole('region', { name: 'Messages' });
  await expect(messages.getByText('Saved the page')).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/chat-made.png` });
  await messages.getByRole('link', { name: 'Before your visit' }).click();

  const frame = page.frameLocator('iframe[title="Before your visit"]');
  await expect(frame.getByRole('button', { name: 'Send' })).toBeVisible();
  const id = new URL(page.url()).pathname.split('/').at(-2) ?? '';

  // The chat opens beside the page, which shows each saved draft without a reload.
  await page.getByRole('button', { name: 'Edit with agent' }).click();
  const panel = page.getByRole('complementary', { name: 'Before your visit chat' });
  await expect(panel.getByText('What do you want to change?')).toBeVisible();
  r.anthropic?.enqueue(
    use('save_page', {
      id,
      revision: 1,
      edits: [{ oldText: '<button>Send', newText: '<button style="background:green">Send it' }],
    }),
    say('The button is green now.'),
  );
  await panel.getByRole('textbox', { name: 'Message' }).fill('Make the button green');
  await panel.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(panel.getByText('The button is green now.')).toBeVisible();
  await expect(frame.getByRole('button', { name: 'Send it' })).toBeVisible({ timeout: 15_000 });
  await expect(panel.getByRole('link', { name: 'Before your visit' })).toHaveCount(0);
  expect(await page.evaluate('document.documentElement.scrollHeight - innerHeight')).toBe(0);
  if (shots) await page.screenshot({ path: `${shots}/chat-beside.png` });
  // From the page's own screen, the button opens the page with its chat.
  await page.goto(`${r.url}/app/pages/${id}`);
  await page.getByRole('button', { name: 'Edit with agent' }).click();
  await expect(panel.getByText('The button is green now.')).toBeVisible();
  await expect(frame.getByRole('button', { name: 'Send it' })).toBeVisible();
  if (shots) {
    await chooseKeyLanguage(page, 'he');
    await page.goto(`${r.url}/app/pages/${id}`);
    await page.getByRole('button', { name: 'עריכה עם הסוכן' }).click();
    await expect(page.getByText('The button is green now.')).toBeInViewport({ ratio: 1 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${shots}/chat-beside-he.png` });
  }
});
