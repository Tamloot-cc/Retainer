import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

export async function verifyJobsPhase3({
  origin,
  workspaceSlug,
  sessionToken,
  memberId,
  client,
  otherAdmin,
  oneOffPlanId,
  taskPlan,
  taskType,
  task,
  model,
  gmail,
  until,
  stageInChat,
}) {
  const require = createRequire(new URL('../../packages/server/package.json', import.meta.url));
  const { chromium, expect } = require('@playwright/test');
  const browser = await chromium.launch();
  const workspaceUrl = `${origin}/app/w/${workspaceSlug}`;
  try {
    const context = await browser.newContext();
    await context.addCookies([
      { name: 'retainer.session_token', value: sessionToken, url: origin },
    ]);
    const page = await context.newPage();
    const adminContext = await browser.newContext();
    await adminContext.addCookies([
      { name: 'retainer.session_token', value: otherAdmin.sessionToken, url: origin },
    ]);
    const adminPage = await adminContext.newPage();
    const confirmPlanChange = async (label) => {
      const review = page.getByRole('region', { name: label, exact: true });
      await review.getByRole('button', { name: label, exact: true }).click();
      await expect(review.getByRole('status')).toHaveText('Change applied.');
    };
    if (oneOffPlanId) {
      assert.equal((await client.jobPlan(oneOffPlanId)).canEdit, true);
      assert.equal((await otherAdmin.client.jobPlan(oneOffPlanId)).canEdit, false);
      const oneOffUrl = `${workspaceUrl}/jobs/plans/${oneOffPlanId}`;
      await page.goto(oneOffUrl);
      await page.getByRole('button', { name: 'More plan actions' }).click();
      await expect(page.getByRole('menuitem', { name: /^Archive plan/ })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('button', { name: 'Withdraw version' })).toBeVisible();
      await adminPage.goto(oneOffUrl);
      await expect(adminPage.getByRole('region', { name: 'Version 1' })).toBeVisible();
      await expect(adminPage.getByRole('button', { name: 'More plan actions' })).toHaveCount(0);
      await expect(adminPage.getByRole('button', { name: 'Withdraw version' })).toHaveCount(0);
      await expect(adminPage.getByRole('button', { name: 'Dry run' })).toHaveCount(0);
    }
    await page.goto(`${workspaceUrl}/jobs/plans/${taskPlan.id}`);
    await page.getByRole('button', { name: 'Dry run', exact: true }).click();
    const preview = page.getByRole('region', { name: 'Dry run' });
    await preview
      .getByLabel('Sample record (optional)')
      .fill(task.label ?? 'Retainer Jobs acceptance');
    await preview.getByRole('button', { name: /Retainer Jobs acceptance/ }).click();
    const sends = gmail.sends.length;
    const requests = model.requests.length;
    await preview.getByRole('button', { name: 'Run preview' }).click();
    await expect(preview.getByRole('status')).toHaveText(
      'Dry run reached a step that needs a live result',
      { timeout: 60_000 },
    );
    await expect(preview.getByText('Read sample data')).toBeVisible();
    await expect(preview.getByText('Needs a live result', { exact: true })).toBeVisible();
    assert.equal(gmail.sends.length, sends);
    assert.equal(model.requests.length, requests);
    assert.equal((await client.jobs({ planId: taskPlan.id })).items.length, 2);

    const plan = await client.createJobPlan('shared');
    const inputs = { reason: 'Confirm the handoff', priority: 2 };
    const decisionVersion = {
      name: 'Get a decision on the selected tasks',
      goal: 'Get a decision on the selected tasks',
      completionCriteria: 'A person answers the question in Review.',
      inputSchema: {
        type: 'object',
        properties: { reason: { type: 'string' }, priority: { type: 'integer' } },
        required: ['reason', 'priority'],
        additionalProperties: false,
      },
      grantCeiling: { records: [], model: false, tools: [] },
      limits: { maxRuns: 2, maxDays: 1, maxSends: 0 },
      intentSteps: {},
      recordAction: { objectTypeId: taskType.id, label: 'Request a decision' },
      source: `export async function main({ deliveries }: JobContext): Promise<JobReport> {
  const answer = deliveries.find((item) => item.kind === 'answer');
  if (answer?.kind === 'answer') return {
    ending: { kind: 'finish', outcome: answer.payload.text ?? 'Answered' },
    notes: {}, log: 'Received the reply.', changed: true
  };
  return {
    ending: { kind: 'ask', question: 'Can this task move forward?' },
    notes: {}, log: 'Waiting for a decision.', changed: true
  };
}`,
    };
    const version = await client.createJobPlanVersion(plan.id, decisionVersion);
    await client.createJobPlanVersion(plan.id, {
      ...decisionVersion,
      name: 'Draft alternative version',
      goal: 'Draft alternative version',
    });
    await until('the checked record action plan', async () => {
      const current = (await client.jobPlan(plan.id)).versions.find(({ id }) => id === version.id);
      assert.notEqual(current?.validation.status, 'invalid', JSON.stringify(current?.validation));
      return current?.validation.status === 'valid';
    });
    await page.goto(`${workspaceUrl}/jobs/plans/${plan.id}?version=${version.id}`);
    await expect(page.getByRole('link', { name: 'View all plan versions' })).toBeVisible();
    const versionReview = page.getByRole('region', { name: 'Version 1' });
    await expect(versionReview).toBeVisible();
    await expect(page.getByRole('region', { name: 'Version 2' })).toHaveCount(0);
    const reviewedCode = versionReview.locator('code');
    const codeSummary = versionReview.getByText('Plan code', { exact: true });
    await expect(reviewedCode).toBeVisible();
    await codeSummary.click();
    await expect(reviewedCode).toBeHidden();
    await codeSummary.click();
    await expect(reviewedCode).toHaveText(decisionVersion.source);
    await versionReview.getByRole('button', { name: 'Approve version' }).click();
    await expect(page.getByText('Active version', { exact: true })).toBeVisible();
    assert.equal((await client.jobPlan(plan.id)).activeVersionId, version.id);

    async function fillInputs(dialog) {
      await dialog.getByLabel('Reason', { exact: true }).fill(inputs.reason);
      await dialog.getByLabel('Priority', { exact: true }).fill(String(inputs.priority));
    }

    async function expectStartingInputs(card) {
      const summary = card.getByText('Starting inputs', { exact: true });
      await expect(summary).toHaveCount(1);
      const evidence = summary.locator('..').locator('pre');
      await expect(evidence).toBeVisible();
      assert.deepEqual(JSON.parse(await evidence.textContent()), inputs);
    }

    const added = [];
    for (const title of ['Decision fixture one', 'Decision fixture two', 'Decision fixture three'])
      added.push((await client.createRecord('task', { values: { title, status: 'todo' } })).record);
    await page.goto(`${workspaceUrl}/o/task`);
    await page.getByRole('link', { name: 'Decision fixture one', exact: true }).click();
    const sheet = page.getByRole('dialog', { name: 'Decision fixture one' });
    const launch = sheet.getByRole('button', { name: 'Request a decision' });
    await launch.click();
    let approval = page.getByRole('dialog', { name: 'Request a decision' });
    await expect(approval).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(approval).not.toBeVisible();
    await expect(sheet).toBeVisible();
    await expect(launch).toBeFocused();
    await launch.click();
    await fillInputs(approval);
    await approval.getByRole('button', { name: 'Review job' }).click();
    await expect(approval.getByText('Decision fixture one')).toBeVisible();
    await expectStartingInputs(approval);
    await approval.getByRole('button', { name: 'Start job' }).click();
    await expect(approval.getByText('Job started', { exact: true })).toBeVisible();

    await page.goto(`${workspaceUrl}/o/task`);
    await page.getByRole('checkbox', { name: 'Select Decision fixture two' }).check();
    await page.getByRole('checkbox', { name: 'Select Decision fixture three' }).check();
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await page.getByRole('menuitem', { name: /Request a decision on 2/ }).click();
    approval = page.getByRole('dialog', { name: 'Request a decision' });
    await fillInputs(approval);
    await approval.getByRole('button', { name: 'Review 2 jobs' }).click();
    await expect(approval.getByText('Decision fixture two')).toBeVisible();
    await expect(approval.getByText('Decision fixture three')).toBeVisible();
    await expectStartingInputs(approval);
    await approval.getByRole('button', { name: 'Start 2 jobs' }).click();
    await expect(approval.getByText('2 jobs started', { exact: true })).toBeVisible();

    const awaiting = await until('the three Jobs questions', async () => {
      const { items } = await client.jobs({ planId: plan.id });
      return items.length === 3 && items.every(({ state }) => state === 'needs_you') ? items : null;
    });
    assert.deepEqual(
      new Set(awaiting.map(({ focus }) => focus?.id)),
      new Set(added.map(({ id }) => id)),
    );
    await page.goto(`${workspaceUrl}/review?tab=jobQuestions`);
    await expect(page.getByText('Can this task move forward?', { exact: true })).toHaveCount(3);
    for (let remaining = awaiting.length; remaining > 0; remaining--) {
      await page.getByLabel('Your reply').first().fill('Proceed from Review');
      await page.getByRole('button', { name: 'Answer', exact: true }).first().click();
      await expect(page.getByText('Can this task move forward?', { exact: true })).toHaveCount(
        remaining - 1,
      );
    }
    await until('the Jobs finished from Review answers', async () => {
      const { items } = await client.jobs({ planId: plan.id });
      return (
        items.length === 3 &&
        items.every(({ state, outcome }) => state === 'done' && outcome === 'Proceed from Review')
      );
    });
    const linked = await stageInChat({
      planId: plan.id,
      expectedVersionId: version.id,
      recordIds: added.slice(1).map(({ id }) => id),
      input: inputs,
    });
    assert.equal((await client.jobs({ planId: plan.id })).items.length, 3);
    await page.goto(`${workspaceUrl}/chat/${linked.chatId}`);
    await expect(page.getByText('Decision fixture two', { exact: true })).toBeVisible();
    await expect(page.getByText('Decision fixture three', { exact: true })).toBeVisible();
    await expectStartingInputs(page);
    await page.getByRole('button', { name: 'Start 2 jobs' }).click();
    await expect(page.getByText('2 jobs started', { exact: true })).toBeVisible();
    await page.goto(new URL(linked.path, origin).href);
    await expect(page.getByText('2 jobs started', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Decision fixture two' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Decision fixture three' })).toBeVisible();
    assert.equal((await client.jobs({ planId: plan.id })).items.length, 5);
    const schedule = await client.createJobPlan('shared');
    const scheduledVersion = await client.createJobPlanVersion(schedule.id, {
      name: 'Check the manual schedule run',
      goal: 'Check the manual schedule run',
      completionCriteria: 'The schedule records a run.',
      inputSchema: {
        type: 'object',
        properties: { reason: { type: 'string' } },
        additionalProperties: false,
      },
      grantCeiling: {
        records: [],
        model: false,
        tools: [],
        triggerMember: { userId: memberId, accounts: [] },
      },
      limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
      intentSteps: {},
      source: `export async function main({ job }: JobContext): Promise<JobReport> {
  return { ending: { kind: 'finish', outcome: job.input.reason ?? 'Scheduled work complete' }, notes: {}, log: 'Ran the schedule.', changed: true };
}`,
    });
    const scheduled = await until('the checked schedule plan', async () => {
      const current = (await client.jobPlan(schedule.id)).versions.find(
        ({ id }) => id === scheduledVersion.id,
      );
      assert.notEqual(current?.validation.status, 'invalid', JSON.stringify(current?.validation));
      return current?.validation.status === 'valid' ? current : null;
    });
    await client.consentJobPlanVersion(schedule.id, scheduled.id, scheduled.approvalDigest);
    await client.approveJobPlanVersion(schedule.id, scheduled.id, null);
    const future = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
    await client.createJobTrigger(schedule.id, {
      expectedVersionId: scheduled.id,
      mode: 'start',
      source: {
        kind: 'schedule',
        cron: `0 0 ${future.getUTCDate()} ${future.getUTCMonth() + 1} *`,
      },
    });
    await page.goto(`${workspaceUrl}/jobs/plans/${schedule.id}`);
    await page.getByRole('button', { name: 'Change time zone' }).click();
    const timeZoneDialog = page.getByRole('dialog', { name: 'Workspace time zone' });
    await timeZoneDialog.getByRole('button', { name: /^Time zone/ }).click();
    await page.getByRole('option', { name: 'America/New York', exact: true }).click();
    await timeZoneDialog.getByRole('button', { name: 'Save time zone' }).click();
    await expect(
      page.getByText('Schedules follow the workspace time zone, America/New_York.'),
    ).toBeVisible();
    assert.deepEqual(await client.workspaceTimeZone(), { timeZone: 'America/New_York' });

    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await confirmPlanChange('Pause');
    await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Run now' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await confirmPlanChange('Resume');
    await expect(page.getByRole('button', { name: 'Run now' })).toBeVisible();

    assert.deepEqual((await client.jobs({ planId: schedule.id })).items, []);

    await adminPage.goto(`${workspaceUrl}/jobs/plans/${schedule.id}`);
    await adminPage.getByRole('button', { name: 'Run now' }).click();
    const ordinaryRun = adminPage.getByRole('dialog', { name: 'Run schedule now' });
    await expect(
      ordinaryRun.getByText('Only Jobs Fixture can add starting inputs.', { exact: false }),
    ).toBeVisible();
    await expect(ordinaryRun.getByRole('checkbox', { name: 'Reason (optional)' })).toHaveCount(0);
    await ordinaryRun.getByRole('button', { name: 'Run schedule' }).click();
    await expect(ordinaryRun.getByRole('link', { name: 'Open job' })).toBeVisible();

    await page.getByRole('button', { name: 'Run now' }).click();
    const runNow = page.getByRole('dialog', { name: 'Run schedule now' });
    await runNow.getByRole('checkbox', { name: 'Reason (optional)' }).check();
    await runNow.getByRole('textbox', { name: 'Reason value' }).fill('Check the handoff');
    await runNow.getByRole('button', { name: 'Run schedule' }).click();
    await expect(runNow.getByRole('link', { name: 'Open job' })).toBeVisible();
    const scheduleRuns = await until('both manual schedule runs', async () => {
      const { items } = await client.jobs({ planId: schedule.id });
      return items.length === 2 && items.every(({ state }) => state === 'done') ? items : null;
    });
    assert.deepEqual(scheduleRuns.map(({ outcome }) => outcome).sort(), [
      'Check the handoff',
      'Scheduled work complete',
    ]);
    await runNow.getByRole('button', { name: 'Done' }).click();

    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await confirmPlanChange('Pause');
    await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Withdraw version' }).click();
    const withdraw = page.getByRole('dialog', { name: 'Withdraw version' });
    await expect(
      withdraw.getByText(/discards held work\. Job history stays available\./),
    ).toBeVisible();
    await withdraw.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'More plan actions' }).click();
    await page.getByRole('menuitem', { name: /^Archive plan/ }).click();
    const archive = page.getByRole('region', { name: 'Archive', exact: true });
    await expect(
      archive.getByText('This automation will be closed to new work. Its history stays available.'),
    ).toBeVisible();
    await confirmPlanChange('Archive');
    await expect(page.getByText('Archived', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Revoke account consent' }).click();
    await page
      .getByRole('dialog', { name: 'Revoke account consent' })
      .getByRole('button', { name: 'Revoke account consent' })
      .click();
    await expect(page.getByRole('button', { name: 'Revoke account consent' })).toHaveCount(0);
    assert.equal(
      (await client.jobPlan(schedule.id)).versions.find(({ id }) => id === scheduled.id)?.consent
        ?.granted,
      false,
    );
    assert.equal((await client.jobs({ planId: schedule.id })).items.length, 2);
    console.log(
      'Jobs Phase 3 browser passed: sandbox dry run, exact version, approved inputs, record, bulk and chat starts, Review answers, schedule lifecycle and workspace time zone.',
    );
  } finally {
    await browser.close();
  }
}
