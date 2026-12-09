import { join } from 'node:path';
import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';

test.use({ agentFixture: true, routineFixture: true, workspaceTemplate: 'sales' });

test('moves pending manual starts to Jobs and preserves legacy receipts and schedule controls', async ({
  page,
  retainer,
}) => {
  const key = retainer.keys.user;
  const screenshots = process.env.RETAINER_CUTOVER_SCREENSHOT_DIR;
  const routine = async (name: string, when: unknown) => {
    const source = {
      manifest: { when, uses: { tools: [], model: false } },
      code: 'export async function main() {}',
    };
    await retainer.request('/routines/validate', source, key);
    expect(await retainer.runRoutines()).toEqual({ executed: 1 });
    const { routineId, versionId } = await retainer.request(
      '/routines',
      {
        ...source,
        name,
        description: 'Follow up with a company.',
        summary: 'Checks in with a company.',
        report: { verdict: 'full', gaps: [] },
      },
      key,
    );
    await retainer.request(`/routines/${routineId}/versions/${versionId}/approve`, {}, key);
    return routineId as string;
  };
  const enrollment = await routine('Company follow-up', { kind: 'enrollment', object: 'company' });
  const schedule = await routine('Weekly follow-up', { kind: 'schedule', cron: '0 9 * * 1' });
  const prepare = async (name: string) => {
    const record = await retainer.request('/objects/company/records', { values: { name } }, key);
    const action = await retainer.request(
      '/routine-actions',
      { kind: 'enrollment', routineId: enrollment, recordIds: [record.id], input: {} },
      retainer.keys.agent,
    );
    return `${retainer.url}${action.previewPath}`;
  };
  const accepted = await prepare('Northwind');
  const pending = await prepare('Blue Harbor');
  await signIn(page, retainer.url, key);
  await page.goto(accepted);
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Open enrollments' })).toBeVisible();

  const scheduleUrl = `${retainer.url}/app/routines/${schedule}`;
  await page.goto(scheduleUrl);
  const openMenu = () => page.getByRole('button', { name: 'Routine actions' }).press('Enter');
  await expect(page.getByRole('button', { name: 'Test on a record…' })).toBeVisible();
  await openMenu();
  await expect(page.getByRole('menuitem', { name: 'Run now…' })).toBeVisible();
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, 'schedule-before.png'),
      animations: 'disabled',
    });

  retainer.enableManualRoutineCutover();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Weekly follow-up' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Test on a record…' })).toHaveCount(0);
  await openMenu();
  await expect(page.getByRole('menuitem', { name: 'Pause' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Archive…' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Run now…' })).toHaveCount(0);
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, 'schedule-cutover.png'),
      animations: 'disabled',
    });

  await page.goto(accepted);
  await expect(page.getByRole('link', { name: 'Open enrollments' })).toBeVisible();
  await page.goto(pending);
  const startInJobs = page.getByRole('link', { name: 'Start new work in Jobs' });
  await expect(startInJobs).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, 'pending-action.png'),
      animations: 'disabled',
    });
  await startInJobs.press('Enter');
  await expect(page.getByRole('heading', { name: 'Jobs', exact: true })).toBeVisible();

  retainer.disableRoutineRuntime();
  await page.goto(pending);
  await expect(page.getByText('The routine runner is unavailable.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, 'pending-history.png'),
      animations: 'disabled',
    });

  await page.goto(accepted);
  const openEnrollments = page.getByRole('link', { name: 'Open enrollments' });
  await expect(openEnrollments).toBeVisible();
  await openEnrollments.click();
  await expect(page.getByRole('heading', { name: 'Company follow-up' })).toBeVisible();
  await expect(
    page.locator('#enrollments').getByRole('link', { name: 'Northwind', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Routine actions' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Stop enrollment for Northwind' })).toHaveCount(0);
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, 'enrollment-history.png'),
      animations: 'disabled',
    });
});

test('starts from the reviewed card, answers in Review, and stops from the routine', async ({
  page,
  retainer,
}) => {
  const key = retainer.keys.user;
  const record = await retainer.request(
    '/objects/company/records',
    { values: { name: 'Acme' } },
    key,
  );
  const source = {
    manifest: {
      when: {
        kind: 'enrollment',
        object: 'company',
        input: {
          type: 'object',
          properties: { goal: { type: 'string', description: 'What to achieve' } },
          additionalProperties: false,
          required: ['goal'],
        },
      },
      limits: { runs: 8, days: 12 },
      uses: { tools: [], model: false },
    },
    code: `export async function main({ enrollment, trigger }: EnrollmentContext<'company'>) {
      if (trigger.reason === 'start')
        return enrollment.ask({ question: 'Should we follow up again?', options: ['Yes', 'No'] });
      await enrollment.note(trigger.answer?.text ?? 'Checking in');
      return enrollment.wake({ at: new Date().toISOString(), reason: 'Review progress' });
    }`,
  };
  const checked = await retainer.request('/routines/validate', source, key);
  expect(await retainer.runRoutines()).toEqual({ executed: 1 });
  const { routineId, versionId } = await retainer.request(
    '/routines',
    {
      ...source,
      name: 'Company follow-up',
      summary: 'Follows up with a company.',
      description: 'Keep following up on a goal.',
      report: { verdict: 'full', gaps: [] },
    },
    key,
  );
  await retainer.request(`/routines/${routineId}/versions/${versionId}/approve`, {}, key);
  const input = { goal: 'Confirm the next review' };
  retainer.anthropic?.enqueue({
    blocks: [
      {
        type: 'tool_use',
        id: 'toolu_enrollment',
        name: 'prepare_enrollment',
        input: {
          routineId,
          recordIds: [record.id],
          input,
        },
      },
    ],
    stopReason: 'tool_use',
  });
  retainer.anthropic?.enqueue({
    blocks: [{ type: 'text', text: 'I prepared the follow-up.' }],
    stopReason: 'end_turn',
  });
  expect(checked.jobId).toBeTruthy();
  await signIn(page, retainer.url, key);
  await page.getByRole('link', { name: 'Chat', exact: true }).click();
  await page.getByRole('textbox', { name: 'Message' }).fill('Follow up with Acme');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Company follow-up · Version 1' })).toBeVisible();
  await expect(page.getByText('Confirm the next review')).toBeVisible();
  await expect(page.getByText('Each record can run up to 8 times over 12 days.')).toBeVisible();
  expect(
    (await retainer.request(`/routines/${routineId}/enrollments`, undefined, key)).enrollments,
  ).toEqual([]);
  const direct = await retainer.request(
    '/routine-actions',
    {
      kind: 'enrollment',
      routineId,
      recordIds: [record.id],
      input,
    },
    retainer.keys.agent,
  );
  const reviewTab = await page.context().newPage();
  await reviewTab.goto(`${retainer.url}${direct.previewPath}`);
  await expect(reviewTab.getByRole('heading', { name: 'Review routine action' })).toBeVisible();
  await expect(reviewTab.getByText('Confirm the next review')).toBeVisible();
  await expect(reviewTab.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
  expect(
    (await retainer.request(`/routines/${routineId}/enrollments`, undefined, key)).enrollments,
  ).toEqual([]);
  expect(await retainer.runRoutines()).toEqual({ executed: 0 });
  await reviewTab.close();
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      /\/v1\/routine-actions\/[^/]+\/confirm$/.test(response.url()),
  );
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const response = await started;
  expect(response.status()).toBe(202);
  expect(response.request().postDataJSON()).toEqual({});
  expect(await retainer.runRoutines()).toEqual({ executed: 1 });
  await expect(page.getByRole('link', { name: 'Open enrollments', exact: true })).toBeVisible();
  const reopened = await page.context().newPage();
  await reopened.goto(page.url());
  await expect(reopened.getByRole('link', { name: 'Open enrollments', exact: true })).toBeVisible();
  await expect(reopened.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
  await reopened.close();

  await page.goto(`${retainer.url}/app/review`);
  await page.getByRole('button', { name: 'Agent questions (1)', exact: true }).click();
  await expect(page.getByText('Should we follow up again?')).toBeVisible();
  await page.getByLabel('Choose an option').selectOption('Yes');
  await page.getByLabel('Your reply').fill('Yes, check in tomorrow');
  await page.getByRole('button', { name: 'Answer', exact: true }).click();
  await expect(page.getByRole('status').getByText('Answered the question for Acme.')).toBeVisible();
  expect(await retainer.runRoutines()).toEqual({ executed: 1 });
  await page.goto(`${retainer.url}/app/routines/${routineId}#enrollments`);
  await expect(page.getByText('Yes, check in tomorrow', { exact: true })).toBeVisible();
  await page.getByText('Run log', { exact: true }).click();
  await expect(page.getByText(/answer · wake/)).toBeVisible();
  await page.getByRole('button', { name: 'Stop enrollment for Acme' }).click();
  await expect(page.getByText('Stopped', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop enrollment for Acme' })).toHaveCount(0);
});

test('offers preparation again when the Start card is more than 24 hours old', async ({
  page,
  retainer,
}) => {
  const key = retainer.keys.user;
  const record = await retainer.request(
    '/objects/company/records',
    { values: { name: 'Acme' } },
    key,
  );
  const source = {
    manifest: {
      when: { kind: 'enrollment', object: 'company' },
      uses: { tools: [], model: false },
    },
    code: 'export async function main() {}',
  };
  await retainer.request('/routines/validate', source, key);
  await retainer.runRoutines();
  const { routineId, versionId } = await retainer.request(
    '/routines',
    {
      ...source,
      name: 'Company follow-up',
      summary: 'Follows up with a company.',
      description: 'Keep following up on a goal.',
      report: { verdict: 'full', gaps: [] },
    },
    key,
  );
  await retainer.request(`/routines/${routineId}/versions/${versionId}/approve`, {}, key);
  retainer.anthropic?.enqueue({
    blocks: [
      {
        type: 'tool_use',
        id: 'toolu_old_enrollment',
        name: 'prepare_enrollment',
        input: {
          routineId,
          recordIds: [record.id],
          input: {},
        },
      },
    ],
    stopReason: 'tool_use',
  });
  retainer.anthropic?.enqueue({
    blocks: [{ type: 'text', text: 'I prepared the follow-up.' }],
    stopReason: 'end_turn',
  });
  await signIn(page, retainer.url, key);
  await page.getByRole('link', { name: 'Chat', exact: true }).click();
  await page.getByRole('textbox', { name: 'Message' }).fill('Follow up with Acme');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
  // Advance only the browser's clock, as when a saved chat is opened the next day.
  await page.clock.setFixedTime(new Date(Date.now() + 25 * 3_600_000));
  await page.reload();
  await expect(
    page.getByText('This action expired. Prepare a new action to continue.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
});
