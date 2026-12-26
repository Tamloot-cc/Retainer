import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  assignCustomerNumber,
  setCustomerNumberWhatsApp,
} from '../src/operator/customer-numbers.js';
import { saveReceived, saveSent } from '../src/whatsapp-channel/messages.js';
import { expect, test } from './fixtures.js';
import { refreshVisiblePage, signIn } from './helpers.js';

// The WhatsApp page (docs/specs/whatsapp-page-v0.md §5 and §9). The page never
// stops polling, so nothing here waits for the network to be idle.

const shots = process.env.RETAINER_WHATSAPP_SHOTS;
/** The screen as it stands, and at the `other` width too when that is given. */
const shot = async (page: Page, name: string, other?: { width: number; height: number }) => {
  if (!shots) return;
  await page.screenshot({ path: `${shots}/${name}.png`, animations: 'disabled' });
  const size = page.viewportSize();
  if (!other || !size) return;
  await page.setViewportSize(other);
  await page.screenshot({
    path: `${shots}/${name}-${other.width}.png`,
    animations: 'disabled',
  });
  await page.setViewportSize(size);
};
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 1000 };
const CLINIC = '+12025550123';
const SECOND = '+12025550165';
const DANA = '+12025550141';
const OMAR = '+12025550152';
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

type Retainer = Parameters<Parameters<typeof test>[2]>[0]['retainer'];

async function clinic(retainer: Retainer) {
  const { owner, keys, request } = retainer;
  const { workspace } = await request('/me', undefined, keys.user);
  for (const number of [CLINIC, SECOND]) {
    await assignCustomerNumber(owner, {
      number,
      providerId: `PN${randomUUID().replaceAll('-', '')}`,
      workspace: workspace.id,
      confirmWorkspace: workspace.id,
    });
    await setCustomerNumberWhatsApp(owner, number, true);
  }
  await request('/whatsapp-chats/page', { on: true }, keys.user, 'PUT');
  const receive = (from: string, body: string, at = new Date(), fields: object = {}) =>
    saveReceived(owner, { to: CLINIC, from, sid: `SM${randomUUID()}`, body, at, ...fields });
  const send = (to: string, text: string, at = new Date(), fields: object = {}) =>
    saveSent(owner, {
      workspace: workspace.id,
      from: CLINIC,
      to,
      key: randomUUID(),
      author: { type: 'agent', id: 'voice-agent:desk', name: 'Front desk' },
      kind: 'text',
      text,
      status: 'sent',
      at,
      ...fields,
    });
  const patient = (name: string, phone: string) =>
    request(
      '/objects/patient/records',
      { values: { name, phones: { primary: phone } } },
      keys.user,
    );
  return { receive, send, patient };
}

const rows = (page: Page, name = 'Chats') =>
  page.getByRole('list', { name, exact: true }).getByRole('listitem');

test.describe('on a desktop', () => {
  test.use({ workspaceTemplate: 'clinic' });

  test('a member reads the chats while new messages arrive', async ({ page, retainer }) => {
    test.slow();
    const { receive, send, patient } = await clinic(retainer);
    await patient('Dana Levi', DANA);
    await patient('Omar Haddad', OMAR);
    await patient('Ben Cohen', '+12025550147');
    await patient('Ruth Cohen', '+12025550147');
    const day = 24 * 60;
    for (let i = 0; i < 80; i++) await receive(DANA, `Earlier note ${i}`, minutesAgo(3 * day - i));
    await send(DANA, 'Hi Dana, a reminder of your visit on Sunday at 10:30.', minutesAgo(day), {
      kind: 'template',
      buttons: ['I’ll be there', 'Change the time'],
      author: { type: 'agent', id: 'voice-agent:reminders', name: 'Visit reminders' },
    });
    await receive(DANA, 'Can I move it to the afternoon?', minutesAgo(8));
    await send(DANA, 'Of course. On Sunday I have *14:00* or *16:30*.', minutesAgo(7));
    await receive(DANA, 'I also started this cream', minutesAgo(6), {
      attachment: { type: 'image/jpeg' },
    });
    await send(DANA, 'You’re booked for *Sunday at 16:30*.', minutesAgo(5));
    await receive(OMAR, 'Are you open on Friday?', minutesAgo(20));
    await send(OMAR, 'Yes, from 8:00 to 13:00.', minutesAgo(19), { status: 'failed' });
    await receive('+12025550147', 'Is Ben’s visit still at 16:00?', minutesAgo(40));
    await receive('+12025550188', 'Do you have a price list?', minutesAgo(60), {
      profileName: 'Avi',
      to: SECOND,
    });
    await signIn(page, retainer.url, retainer.keys.reader);
    await page.getByRole('link', { name: 'WhatsApp', exact: true }).click();
    await expect(rows(page)).toHaveCount(4);
    await expect(rows(page).first()).toContainText('Dana Levi');
    await expect(rows(page).nth(1)).toContainText('Not sent');
    await expect(rows(page).nth(2)).toContainText('Ben Cohen, Ruth Cohen');
    await expect(rows(page).nth(3)).toContainText('Not in Retainer');
    await expect(page.getByText('Choose a chat')).toBeVisible();
    await shot(page, 'list-en', PHONE);

    // The chat opens at its newest message, formatted, with who sent each one.
    await rows(page).first().getByRole('link').click();
    const thread = page.getByRole('region', { name: 'Messages' });
    await expect(thread.getByText('Sunday at 16:30', { exact: true })).toBeInViewport();
    await expect(thread.locator('strong', { hasText: 'Sunday at 16:30' })).toBeVisible();
    await expect(thread.getByText('Photo', { exact: true })).toBeVisible();
    await expect(thread.getByText('Visit reminders')).toBeVisible();
    await expect(thread.getByText('Change the time')).toBeVisible();
    await expect(page.getByText('This page is read-only')).toBeVisible();
    await expect(page.getByRole('textbox')).toHaveCount(0);
    await shot(page, 'chat-en', PHONE);

    // While the pointer is on the list, rows update where they are and new chats wait.
    await rows(page).nth(1).hover();
    await receive(OMAR, 'Can I come next Friday?');
    await receive('+12025550199', 'Hello, is this the clinic?', new Date(), { profileName: 'Tal' });
    await receive(DANA, 'Thank you!');
    await expect(thread.getByText('Thank you!')).toBeInViewport({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: /new$/ })).toBeVisible({ timeout: 15_000 });
    await expect(rows(page)).toHaveCount(4);
    await expect(rows(page).first()).toContainText('Dana Levi');
    await expect(rows(page).nth(1)).toContainText('Can I come next Friday?');
    await shot(page, 'new-en');
    await page.getByRole('button', { name: /new$/ }).click();
    await expect(rows(page)).toHaveCount(5);
    await expect(page.getByRole('button', { name: /new$/ })).toHaveCount(0);

    // Older messages load above, without moving what is being read.
    await expect(thread.getByText('Earlier note 0', { exact: true })).toHaveCount(0);
    await thread.hover();
    await expect(async () => {
      await page.mouse.wheel(0, -4000);
      await expect(thread.getByText('Earlier note 0', { exact: true })).toBeInViewport({
        timeout: 500,
      });
    }).toPass({ timeout: 20_000 });
    await expect(thread.getByText(/^Earlier note \d+$/)).toHaveCount(80);

    // A name opens its record beside the chat.
    await page.getByRole('heading', { level: 2 }).getByRole('link', { name: 'Dana Levi' }).click();
    await expect(page.getByRole('dialog', { name: 'Dana Levi' })).toBeVisible();
    await page.keyboard.press('Escape');

    await page.getByLabel('Search names and numbers').fill('omar');
    await expect(rows(page)).toHaveCount(1);
    await page.getByLabel('Search names and numbers').fill('nobody at all');
    await expect(page.getByText('No matching chats')).toBeVisible();
    await page.getByRole('button', { name: 'Clear search' }).click();
    await expect(rows(page)).toHaveCount(5);
    await page.getByRole('button', { name: /^Filter by object/ }).click();
    await page.getByRole('option', { name: 'Not in Retainer' }).click();
    await expect(rows(page)).toHaveCount(2);

    // Turned off meanwhile: the chats go, and so does the link.
    await retainer.request('/whatsapp-chats/page', { on: false }, retainer.keys.user, 'PUT');
    await refreshVisiblePage(page);
    await expect(page.getByText('The WhatsApp page is off')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('An Admin can turn it on.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'WhatsApp', exact: true })).toHaveCount(0);
  });

  test('says when there are no chats, and keeps them when a refresh fails', async ({
    page,
    retainer,
  }) => {
    const { receive } = await clinic(retainer);
    await signIn(page, retainer.url, retainer.keys.user);
    await page.getByRole('link', { name: 'WhatsApp', exact: true }).click();
    await expect(page.getByText('No chats yet')).toBeVisible();
    await expect(page.getByText(CLINIC)).toBeVisible();
    await shot(page, 'empty-en');
    await receive(OMAR, 'Hello', new Date(), { profileName: 'Omar' });
    await expect(rows(page)).toHaveCount(1, { timeout: 15_000 });
    const list = /\/v1\/whatsapp-chats(\?|$)/;
    await page.route(list, (route) => route.abort());
    await expect(page.getByText('These chats may be out of date.')).toBeVisible({
      timeout: 20_000,
    });
    await expect(rows(page)).toHaveCount(1);
    await page.unroute(list);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByText('These chats may be out of date.')).toHaveCount(0);
  });
});

test.describe('on a phone, in Hebrew', () => {
  test.use({
    workspaceTemplate: 'clinic',
    locale: 'he-IL',
    viewport: PHONE,
    hasTouch: true,
  });

  test('the list and the chat are separate screens', async ({ page, retainer }) => {
    const { receive, send, patient } = await clinic(retainer);
    await patient('דנה לוי', DANA);
    await patient('עומר חדאד', OMAR);
    const desk = { author: { type: 'agent', id: 'voice-agent:desk', name: 'דלפק הקבלה' } };
    await receive(OMAR, 'אתם פתוחים ביום שישי?', minutesAgo(30));
    await receive(DANA, 'היי, אפשר להזיז לאחר הצהריים?', minutesAgo(9));
    await send(DANA, 'בטח. ביום ראשון יש *14:00* או *16:30*. מה נוח יותר?', minutesAgo(8), desk);
    await receive(DANA, '16:30. Thank you!', minutesAgo(7));
    await send(DANA, 'קבעתי לך: *יום ראשון ב-16:30*.', minutesAgo(6), desk);
    await page.goto(`${retainer.url}/app/whatsapp`);
    await page.locator('input[type="password"]').fill(retainer.keys.user);
    await page.keyboard.press('Enter');
    const list = rows(page, 'צ׳אטים');
    await expect(list).toHaveCount(2);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await shot(page, 'list-he-phone');
    await list.first().getByRole('link').click();
    await expect(list).toHaveCount(0);
    const thread = page.getByRole('region', { name: 'הודעות' });
    await expect(thread.getByText('יום ראשון ב-16:30')).toBeInViewport();
    await expect(page.getByText('אפשר רק לקרוא בדף הזה')).toBeVisible();
    // The person is at the start side, which is the right one here.
    const box = async (text: string) => {
      const found = await thread.getByText(text).boundingBox();
      if (!found) throw new Error(`No box for ${text}`);
      return found;
    };
    const [person, desktop] = [await box('Thank you'), await box('מה נוח יותר')];
    expect(person.x + person.width).toBeGreaterThan(desktop.x + desktop.width);
    await receive(DANA, 'תודה רבה');
    await expect(thread.getByText('תודה רבה')).toBeInViewport({ timeout: 15_000 });
    await shot(page, 'chat-he-phone', DESKTOP);
    await page.getByRole('link', { name: 'חזרה לצ׳אטים' }).click();
    await expect(list.first()).toContainText('דנה לוי');
  });
});
