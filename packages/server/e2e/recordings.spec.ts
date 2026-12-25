import { expect, test } from './fixtures.js';
import { expectHint, refreshVisiblePage, signIn } from './helpers.js';
import { isolatedName } from './localization-helpers.js';

/**
 * Recording in the web app (recording spec §12, §16.2 "Web"): record with a
 * fake microphone, close the tab before it is sent, come back and finish;
 * then play and jump from the transcript.
 */
test.use({
  fileStorage: true,
  recordingNotes: true,
  launchOptions: {
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  },
  permissions: ['microphone'],
});

test('records the microphone, survives a closed tab, finishes, and plays from the transcript', async ({
  page,
  context,
  retainer: r,
}) => {
  test.setTimeout(90_000);
  await r.request('/recordings/settings', { enabled: true }, r.keys.user, 'PUT');
  await signIn(page, r.url, r.keys.user);
  await page.getByRole('link', { name: 'Recordings', exact: true }).click();
  const panel = page.getByRole('main');
  // No speech key on this server: the notice says the recording, not its text, is shared.
  await expect(
    panel.getByText(/^Everyone in .* will be able to open the recording\.$/),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Recordings', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/recordings$/);
  await expect(panel.getByText('Acme')).toBeVisible();
  await panel.getByRole('button', { name: 'Start recording' }).click();
  await expect(panel.getByLabel('Recording time')).toBeVisible();
  // A few seconds of audio, saved second by second; then the tab closes mid-recording.
  await page.waitForTimeout(4000);
  const [{ id }] = (await r.request('/recordings', undefined, r.keys.user)).recordings;
  await page.close();

  const again = await context.newPage();
  await again.goto(`${r.url}/app/`);
  await expect(again.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
  await again.getByRole('link', { name: 'Recordings', exact: true }).click();
  const back = again.getByRole('main');
  await expect(back.getByText('Not sent yet')).toBeVisible();
  await back.getByRole('button', { name: 'Finish', exact: true }).click();
  await expect(back.getByText('Not sent yet')).toHaveCount(0);
  await expect
    .poll(async () => (await r.request(`/recordings/${id}`, undefined, r.keys.user)).status)
    .toBe('sealed');
  await r.processRecordings();
  const done = await r.request(`/recordings/${id}`, undefined, r.keys.user);
  expect(done).toMatchObject({ status: 'done', partial: false });
  expect(done.durationMs).toBeGreaterThan(2000);
  // The row's title and its Open link both lead to the event.
  const completed = back.getByRole('link', { name: /^Open: / });
  await expect(completed).toBeVisible({
    timeout: 10_000,
  });
  const recordingList = /\/v1\/recordings\?(?!.*outstanding=true)/;
  await again.route(recordingList, (route) => route.abort());
  await refreshVisiblePage(again);
  await expect(back.getByText('Couldn’t refresh recordings')).toBeVisible();
  await expect(completed).toBeVisible();
  await again.unroute(recordingList);
  await back.getByRole('button', { name: 'Try again' }).click();
  await expect(back.getByText('Couldn’t refresh recordings')).toHaveCount(0);
  await expect(completed).toBeVisible();

  // No speech key here: give the recording a transcript, as the transcribe job would.
  await r.owner`update recordings set transcript='ready', turns=${r.owner.json([
    { speaker: 'speaker_0', startMs: 0, text: 'Thanks for joining.' },
    { speaker: 'speaker_1', startMs: 2000, text: 'Happy to be here.' },
  ])} where id=${id}`;
  await again.goto(`${r.url}/app/e/${done.eventId}`);
  await expect(again.getByText('Length')).toBeVisible();
  const audio = again.getByLabel('Meeting audio');
  await expect(audio).toBeVisible();
  await again.getByRole('button', { name: /Happy to be here\./ }).click();
  await expect
    .poll(() => audio.evaluate((el) => (el as unknown as { currentTime: number }).currentTime))
    .toBeGreaterThanOrEqual(1.9);
  // Naming a speaker shows the name in place of the label.
  await again.getByRole('button', { name: 'Name Speaker 2' }).click();
  await again.getByLabel('Name for Speaker 2').fill('Noa');
  await again.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(again.getByRole('button', { name: /Noa Happy to be here\./ })).toBeVisible();
});

test('finishes a recording saved on this device after Recording is turned off', async ({
  page,
  context,
  retainer: r,
}) => {
  test.setTimeout(90_000);
  await r.request('/recordings/settings', { enabled: true }, r.keys.user, 'PUT');
  await signIn(page, r.url, r.keys.user);
  await page.getByRole('link', { name: 'Recordings', exact: true }).click();
  const panel = page.getByRole('main');
  await panel.getByRole('button', { name: 'Start recording' }).click();
  await expect(panel.getByLabel('Recording time')).toBeVisible();
  await page.waitForTimeout(3000);
  const [{ id }] = (await r.request('/recordings', undefined, r.keys.user)).recordings;
  await page.close();
  await r.request('/recordings/settings', { enabled: false }, r.keys.user, 'PUT');

  const again = await context.newPage();
  await again.goto(`${r.url}/app/`);
  await again.getByRole('link', { name: 'Recordings', exact: true }).click();
  const back = again.getByRole('main');
  await expect(back.getByText('Recording is turned off in this workspace.')).toBeVisible();
  await expect(back.getByText('Not sent yet')).toBeVisible();
  await back.getByRole('button', { name: 'Finish', exact: true }).click();
  await expect
    .poll(async () => (await r.request(`/recordings/${id}`, undefined, r.keys.user)).status)
    .toBe('sealed');
});

test('keeps the recording info text open to read on a server without file storage', async ({
  browser,
  retainer: r,
}) => {
  const phone = await browser.newContext({ hasTouch: true });
  const page = await phone.newPage();
  await page.route('**/v1/recordings/config', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), available: false } });
  });
  await signIn(page, r.url, r.keys.user);
  await page.goto(new URL('settings?tab=recording', page.url()).href);
  const about = page.getByRole('button', { name: `About ${isolatedName('Keep audio')}` });
  const text = page.getByRole('tooltip').filter({ hasText: 'deletes its audio too' });
  await expect(page.getByRole('button', { name: '30 days' })).toBeDisabled();
  await about.focus();
  await expect(text).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(text).toHaveCount(0);
  const box = await about.boundingBox();
  if (!box) throw new Error('The info button is not on screen');
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await expect(text).toBeVisible();
  await phone.close();
});

test('uses the workspace notes destination and renders pending, failed and ready notes above the transcript', async ({
  page,
  retainer: r,
}) => {
  await r.request('/recordings/settings', { enabled: true }, r.keys.user, 'PUT');
  await signIn(page, r.url, r.keys.user);
  await page.goto(new URL('settings', page.url()).href);
  await expect(page.getByRole('heading', { name: 'AI notes' })).toBeVisible();
  const form = page.getByRole('form', { name: 'AI notes' });
  await expect(form.getByText('Notes for Conversation', { exact: true })).toBeVisible();
  await expect(form.getByText('Notes', { exact: true })).toBeVisible();
  const instructions = form.getByLabel('Instructions for notes');
  await instructions.fill('Summarize decisions first.');
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith('/v1/recordings/settings') && response.request().method() === 'PUT',
  );
  await page.getByRole('button', { name: 'Save AI notes' }).click();
  expect((await saved).ok()).toBe(true);
  const settings = await r.request('/recordings/settings', undefined, r.keys.user);
  expect(settings.notes.instructions).toBe('Summarize decisions first.');
  expect(settings.notes.createGuests).toBe(false);
  const fieldId = settings.notes.fields[settings.eventType.id];
  expect(fieldId).toBeTruthy();

  const event = await r.request(
    '/events',
    {
      type: 'conversation',
      channel: 'recording',
      title: 'Launch planning',
      occurredAt: new Date(Date.now() - 60_000).toISOString(),
      fields: { notes: '## Decision\nLaunch in June.' },
    },
    r.keys.user,
    'POST',
  );
  const started = await r.request(
    '/recordings',
    {
      clientRecordingId: 'notes-browser-test',
      source: 'web',
      mediaType: 'audio/webm',
      startedAt: new Date().toISOString(),
    },
    r.keys.user,
    'POST',
  );
  const id = started.recording.id;
  await r.owner`update recordings set status='done',event_id=${event.id},notes_status='pending',
    transcript='ready',turns='[{"speaker":"speaker_0","startMs":0,"text":"Launch in June."}]'
    where id=${id}`;
  await page.goto(`${r.url}/app/e/${event.id}`);
  await expect(page.getByRole('status').filter({ hasText: 'Writing the notes' })).toBeVisible();
  await r.owner`update recordings set notes_status='failed',notes_error='model' where id=${id}`;
  await page.reload();
  await expect(page.getByText('Notes could not be written.')).toBeVisible();
  await r.owner`update recordings set notes_status='ready',notes_error=null,notes_field_id=${fieldId} where id=${id}`;
  await page.reload();
  const notes = page.getByRole('heading', { name: 'AI notes' }).locator('../..');
  await expect(notes.getByRole('heading', { name: 'Decision' })).toBeVisible();
  await expectHint(notes, 'AI notes', 'Written by AI from the transcript.');
  await expect(notes.getByText('Launch in June.', { exact: true })).toBeVisible();
});
