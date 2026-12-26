import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { BrowserContext, Page } from '@playwright/test';
import type {
  AutomationDetail,
  AutomationPage,
  AutomationStatus,
  JobBulkReviewLink,
  JobCapabilities,
  JobDraftReference,
  JobDraftReview,
  JobPlanAuthoring,
  JobPlanVersionInput,
  JobPreviewReport,
} from '@retainer/shared';
import { jobStartAtForInstant } from '@retainer/shared';
import { assignCustomerNumber } from '../src/operator/customer-numbers.js';
import { pauseForIncident } from '../src/operator/job-plan.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import { selectViewLevel } from './helpers.js';
import { chooseAccountLanguage, isolatedName } from './localization-helpers.js';
import { captureState } from './state-audit-capture.js';

test.use({ withMicrosoft: false, jobsAuthoring: true });

const profile = { name: 'Alex Carter', email: 'alex@example.test', sub: 'jobs-browser-admin' };
const named = { name: 'Riley Chen', email: 'riley@example.test', sub: 'jobs-browser-named' };
const version = {
  name: 'Check this handoff',
  goal: 'Check this handoff',
  completionCriteria: 'The handoff is checked',
  source: `export async function main({ job }: JobContext): Promise<JobReport> {
    return { ending: { kind: 'finish', outcome: String(job.input.reason ?? 'Done') }, notes: {}, log: '', changed: false };
  }`,
  inputSchema: {
    type: 'object',
    properties: { reason: { type: 'string' } },
    additionalProperties: false,
  },
  grantCeiling: { records: [], tools: [], model: false },
  limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
  intentSteps: {},
} satisfies JobPlanVersionInput;

test.beforeEach(async ({ accounts, context }) => {
  await accounts.signIn(context, profile);
  const org = await createOrganization(accounts.owner, { name: 'Browser Jobs' });
  await setOrganizationMember(accounts.owner, {
    organization: org.id,
    email: profile.email,
    role: 'owner',
  });
  await createWorkspace(accounts.owner, {
    organization: org.id,
    name: 'Browser Jobs',
    slug: 'browser-jobs',
    template: 'starter',
  });
});

function workspaceRequest(context: BrowserContext, url: string, workspaceId: string) {
  return async <T>(path: string, data?: unknown, headers: Record<string, string> = {}) => {
    const response = await context.request.fetch(`${url}${path}`, {
      headers: {
        origin: url,
        'x-retainer-client': 'web',
        'x-retainer-workspace': workspaceId,
        ...headers,
      },
      ...(data !== undefined ? { method: 'POST', data } : {}),
    });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()) as T;
  };
}

/** An init script that runs `statements` as soon as the page has its root element. */
const tool = (name: string, input: unknown) => ({
  blocks: [
    { type: 'tool_use' as const, id: `toolu_${randomUUID().replaceAll('-', '')}`, name, input },
  ],
  stopReason: 'tool_use',
});

const reply = (text: string) => ({
  blocks: [{ type: 'text' as const, text }],
  stopReason: 'end_turn',
});

test.describe('Calls and follow-up', () => {
  test.use({ phoneFixture: true });

  test('asks for one phone and after-call decision when no agent acts for the person, without blocking on a dry run', async ({
    accounts,
    context,
  }) => {
    test.setTimeout(90_000);
    const [ws] = await accounts.owner<
      { id: string }[]
    >`select id from workspaces where slug='browser-jobs'`;
    const [event] = await accounts.owner<
      { id: string }[]
    >`select universal_id as id from object_types where name_singular='conversation'`;
    const [member] = await accounts.owner<
      { id: string }[]
    >`select id from users where email=${profile.email}`;
    if (!ws || !event || !member) throw new Error('Missing phone setup fixtures');
    const request = workspaceRequest(context, accounts.url, ws.id);
    const setup = await request<AutomationStatus>('/v1/automations/prepare', {
      intent: 'create',
      idempotencyKey: randomUUID(),
      candidate: {
        kind: 'voice_agent',
        definition: {
          name: 'Joint reception',
          language: 'English',
          instructions: 'Answer calls for the clinic.',
          event: event.id,
          voice: { greeting: 'Hello from reception.' },
        },
        followUp: {
          kind: 'shared',
          version: {
            ...version,
            name: 'After-call check',
            goal: 'Check the booking after the call.',
            grantCeiling: { ...version.grantCeiling, triggerMember: { userId: member.id } },
          },
        },
      },
    });
    const [agent] = await accounts.owner<
      { id: string }[]
    >`select id from voice_agents where workspace_id=${ws.id} and name='Joint reception'`;
    if (!agent) throw new Error('Missing staged Voice');
    await accounts.checkJobDrafts(ws.id);
    await assignCustomerNumber(accounts.owner, {
      number: '+12025550157',
      workspace: ws.id,
      confirmWorkspace: ws.id,
      agent: agent.id,
      providerId: `PN${'d'.repeat(32)}`,
    });
    const link = await context.newPage();
    await link.goto(`${accounts.url}${setup.statusPath}`);
    const card = link.getByRole('region', { name: 'Turn on Joint reception?' });
    await expect(card.getByText('After each answered call')).toBeVisible();
    await expect(card).toContainText('Check the booking after the call.');
    const details = await context.newPage();
    const href = await card.getByRole('link', { name: 'Details' }).getAttribute('href');
    if (!href) throw new Error('Missing Details link');
    await details.goto(new URL(href, accounts.url).href);
    await expect(details.getByRole('button', { name: 'Start test call' })).toBeVisible();
    await expect(
      details.getByRole('link', { name: 'After-call details and dry run' }),
    ).toBeVisible();
    await expect(details.getByRole('button', { name: 'Turn on both' })).toHaveCount(0);
    await details.close();
    await request(`/v1/automations/requests/${setup.requestId}/preview`, {
      expectedRevision: setup.revision,
      component: 'job',
      idempotencyKey: randomUUID(),
      callSample: { outcome: 'answered', identified: true },
      sample: { input: {} },
    });
    await expect(card.getByText('Trying it now…')).toBeVisible();
    await expect(card.getByRole('button', { name: 'Turn on both' })).toBeEnabled();
    const shots = process.env.RETAINER_AUTOMATION_SCREENSHOTS;
    if (shots) {
      await card.screenshot({ path: `${shots}/joint-decision-page.png` });
      await link.setViewportSize({ width: 390, height: 860 });
      await expect.poll(() => link.locator('html').evaluate((root) => root.scrollWidth)).toBe(390);
      await card.screenshot({ path: `${shots}/joint-decision-mobile.png` });
    }
    await card.getByRole('button', { name: 'Turn on both' }).click();
    await expect(link.getByRole('region', { name: 'Automation change applied' })).toContainText(
      'On',
    );
    expect(
      await accounts.owner`select id from voice_agent_versions where agent_id=${agent.id}`,
    ).toHaveLength(1);
    expect(
      await accounts.owner`select status from job_triggers where workspace_id=${ws.id}`,
    ).toEqual([{ status: 'enabled' }]);
    await link.close();
  });

  test('turns on reception and its after-call work from one request in chat, with no decision', async ({
    accounts,
    context,
    page,
  }) => {
    test.setTimeout(90_000);
    const [ws] = await accounts.owner<
      { id: string }[]
    >`select id from workspaces where slug='browser-jobs'`;
    const [event] = await accounts.owner<
      { id: string }[]
    >`select universal_id as id from object_types where name_singular='conversation'`;
    const [member] = await accounts.owner<
      { id: string }[]
    >`select id from users where email=${profile.email}`;
    if (!ws || !event || !member || !accounts.anthropic)
      throw new Error('Missing phone setup fixtures');
    const app = `${accounts.url}/app/w/browser-jobs`;
    const request = workspaceRequest(context, accounts.url, ws.id);
    accounts.anthropic.enqueue(
      tool('prepare_automation', {
        request: {
          intent: 'create',
          idempotencyKey: randomUUID(),
          candidate: {
            kind: 'voice_agent',
            definition: {
              name: 'Joint reception',
              language: 'English',
              instructions: 'Answer calls for the clinic.',
              event: event.id,
              voice: { greeting: 'Hello from reception.' },
            },
            followUp: {
              kind: 'shared',
              version: {
                ...version,
                name: 'After-call check',
                goal: 'Check the booking after the call.',
                grantCeiling: { ...version.grantCeiling, triggerMember: { userId: member.id } },
              },
            },
          },
        },
      }),
      reply('I prepared reception and the follow-up together.'),
    );
    await page.goto(`${app}/automations`);
    await page.locator('header').getByRole('link', { name: 'New automation', exact: true }).click();
    await send(page, 'Set up reception and a booking check after incoming calls.');
    await expect(page.getByText('I prepared reception and the follow-up together.')).toBeVisible();
    const setup = (await request<AutomationPage>('/v1/automations?filter=setups')).setups?.[0];
    if (!setup) throw new Error('Missing joint setup');
    await expect(page.getByText('Turning on', { exact: false }).first()).toBeVisible();
    await assignCustomerNumber(accounts.owner, {
      number: '+12025550158',
      workspace: ws.id,
      confirmWorkspace: ws.id,
      providerId: `PN${'e'.repeat(32)}`,
    });
    await accounts.checkJobDrafts(ws.id);
    const live = page.getByRole('region', { name: 'Automation change applied' });
    await expect(live).toContainText('On · Joint reception');
    await expect(page.getByRole('button', { name: /^Turn on/ })).toHaveCount(0);
    const shots = process.env.RETAINER_AUTOMATION_SCREENSHOTS;
    if (shots) await page.screenshot({ path: `${shots}/chat-live.png` });
    expect(
      await accounts.owner`select status from job_triggers where workspace_id=${ws.id}`,
    ).toEqual([{ status: 'enabled' }]);
    // Home lists it, with Undo.
    await page.goto(`${accounts.url}/app/w/browser-jobs/`);
    const changes = page.getByRole('region', { name: 'Changed by your agents' });
    await expect(changes).toContainText('Joint reception');
    if (shots) {
      await page.screenshot({ path: `${shots}/home-agent-changes.png` });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: `${shots}/home-agent-changes-mobile.png` });
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
    // The page its email opens pauses it.
    await page.goto(`${accounts.url}${setup.statusPath}`);
    const pause = page.getByRole('button', { name: 'Pause answering' });
    await expect(pause).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/decide-live.png` });
    await pause.click();
    await expect
      .poll(
        async () => (await accounts.owner`select pause_reason from voice_agents`)[0]?.pause_reason,
      )
      .toBeTruthy();
  });

  test('opens Voice and follow-up publication directly and preserves the rule on an edit', async ({
    accounts,
    browser,
    context,
    page,
  }) => {
    test.setTimeout(90_000);
    const [ws] = await accounts.owner<
      { id: string }[]
    >`select id from workspaces where slug='browser-jobs'`;
    const [event] = await accounts.owner<
      { id: string }[]
    >`select universal_id as id from object_types where name_singular='conversation'`;
    const [match] = await accounts.owner<{ id: string }[]>`
      select f.universal_id as id from fields f join object_types o on o.id=f.object_type_id
      where o.name_singular='person' and f.name='phones'`;
    const [member] = await accounts.owner<
      { id: string }[]
    >`select id from users where email=${profile.email}`;
    if (!ws || !event || !match || !member || !accounts.anthropic)
      throw new Error('Missing combined setup fixtures');
    const model = accounts.anthropic;
    const app = `${accounts.url}/app/w/browser-jobs`;
    const request = workspaceRequest(context, accounts.url, ws.id);
    model.enqueue(
      tool('prepare_automation', {
        request: {
          intent: 'create',
          idempotencyKey: randomUUID(),
          candidate: {
            kind: 'voice_agent',
            definition: {
              name: 'Reception',
              language: 'English',
              instructions: 'Answer incoming calls.',
              event: event.id,
              records: { match: [match.id] },
              voice: { greeting: 'Hello, this is reception.' },
            },
            jobSetup: {
              goal: 'Check for a booking after the call.',
              start: 'After an answered call',
              direction: 'inbound',
            },
          },
        },
      }),
      reply('The voice is ready to review.'),
    );
    await page.goto(`${app}/automations`);
    await page.locator('header').getByRole('link', { name: 'New automation', exact: true }).click();
    await send(page, 'Set up reception and check bookings after answered calls.');
    await expect(page.getByText('The voice is ready to review.')).toBeVisible();
    const originalChat = page.url();
    await expect(page.getByRole('button', { name: 'Continue setup' })).toHaveCount(0);
    const setup = (await request<AutomationPage>('/v1/automations?filter=setups')).setups?.[0];
    if (!setup) throw new Error('Missing durable setup');
    // The voice is live already. The after-call work still waits for a line.
    const noLine = page.getByText(/needs a phone number or web link before it can start/);
    await expect(noLine).toBeVisible();
    await expect(page.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0);
    await page.goto(`${accounts.url}${setup.statusPath}`);
    await expect(noLine).toBeVisible();
    const [build] = await accounts.owner<{ definition: Record<string, unknown> }[]>`
      select definition from feature_build_drafts where workspace_id=${ws.id} and feature='voice_agent'`;
    const [agent] = await accounts.owner<{ id: string; active_version_id: string }[]>`
      select id,active_version_id from voice_agents where workspace_id=${ws.id} and name='Reception'`;
    if (!build || !agent) throw new Error('Missing the published voice');
    expect(build.definition).not.toHaveProperty('jobSetup');
    await assignCustomerNumber(accounts.owner, {
      number: '+12025550137',
      workspace: ws.id,
      confirmWorkspace: ws.id,
      agent: agent.id,
      providerId: `PN${'c'.repeat(32)}`,
    });
    await expect(
      page.getByText(/^The agent stopped before it finished setting it up/),
    ).toBeVisible();
    await expect(page.getByText(/saved Job step|Refresh capabilities/)).toHaveCount(0);
    if (process.env.RETAINER_AUTOMATION_SCREENSHOTS) {
      await page.screenshot({
        path: `${process.env.RETAINER_AUTOMATION_SCREENSHOTS}/reception-setup.png`,
      });
      const mobile = await browser.newContext({
        locale: 'he-IL',
        viewport: { width: 390, height: 860 },
        isMobile: true,
        hasTouch: true,
        storageState: await context.storageState(),
      });
      const phone = await mobile.newPage();
      await phone.goto(`${accounts.url}${setup.statusPath}`);
      await expect(phone.getByRole('button', { name: 'המשך בצ׳אט שלו' })).toBeVisible();
      await phone.screenshot({
        path: `${process.env.RETAINER_AUTOMATION_SCREENSHOTS}/reception-mobile.png`,
      });
      await mobile.close();
    }
    const [available] =
      (await request<JobCapabilities>('/v1/jobs/capabilities')).inboundCalls ?? [];
    if (!available) throw new Error('Missing eligible line');
    const prepare = {
      intent: 'continue',
      requestId: setup.requestId,
      expectedRevision: setup.revision,
      step: 'job',
      lineId: available.lineId,
      idempotencyKey: randomUUID(),
      candidate: {
        kind: 'shared',
        version: {
          ...version,
          name: 'Check the booking',
          goal: 'Check the booking after an answered call.',
          grantCeiling: { ...version.grantCeiling, triggerMember: { userId: member.id } },
        },
      },
    };
    await page.getByRole('button', { name: 'Continue in its chat', exact: true }).click();
    await expect(page).toHaveURL(originalChat);
    model.enqueue(
      tool('get_automation_status', { requestId: setup.requestId }),
      tool('prepare_automation', { request: { ...prepare, lineId: randomUUID() } }),
      reply('Reception is live. The follow-up still needs review.'),
    );
    await send(page, 'Continue this saved setup.');
    await expect(
      page.getByText('Reception is live. The follow-up still needs review.'),
    ).toBeVisible();
    expect(await accounts.owner`select id from job_drafts`).toEqual([]);
    model.enqueue(
      {
        blocks: [
          ...tool('prepare_automation', { request: prepare }).blocks,
          ...tool('prepare_automation', { request: prepare }).blocks,
        ],
        stopReason: 'tool_use',
      },
      reply('Review the follow-up plan.'),
    );
    await send(page, 'Use the assigned line.');
    await expect(page.getByText('Review the follow-up plan.')).toBeVisible();
    expect(await accounts.owner`select id from job_drafts`).toHaveLength(1);
    const status = () =>
      request<AutomationStatus>(`/v1/automations/requests/${setup.requestId}/status`);
    const first = await status();
    const initial = first.steps.find(({ kind }) => kind === 'job');
    if (!initial?.ref || !initial.revisionId) throw new Error('No Job to inspect');
    await request(`/v1/job-plans/${initial.ref.id}/versions/${initial.revisionId}/withdraw`, {});
    const replacement = await request<AutomationStatus>('/v1/automations/prepare', {
      ...prepare,
      expectedRevision: first.revision,
      idempotencyKey: randomUUID(),
      replaceClosed: true,
    });
    expect(await accounts.owner`select id from job_drafts`).toHaveLength(2);
    expect(await accounts.owner`select id from voice_agent_versions`).toHaveLength(1);
    await accounts.checkJobDrafts(ws.id);
    await page.goto(`${accounts.url}${replacement.statusPath}`);
    // A call follow-up has nothing to run on until someone calls.
    await expect
      .poll(
        async () =>
          (
            await request<AutomationStatus>(
              `/v1/automations/requests/${replacement.requestId}/status`,
            )
          ).preview?.state,
      )
      .toBe('skipped');
    const publishWithAccess = page.getByRole('button', { name: 'Turn on', exact: true });
    await expect(publishWithAccess).toBeVisible();
    if (process.env.RETAINER_AUTOMATION_SCREENSHOTS)
      await page.screenshot({
        path: `${process.env.RETAINER_AUTOMATION_SCREENSHOTS}/follow-up-publish.png`,
      });
    await publishWithAccess.click();
    // Away from its chat, the decision stays and says what it did.
    await expect(page.getByText('On since just now.')).toBeVisible();
    await page.getByRole('link', { name: 'Open automation' }).click();
    await expect(
      page.getByRole('heading', { name: 'Check the booking', level: 1 }).first(),
    ).toBeVisible();
    const detail = await request<AutomationDetail>(`/v1/automations/voice_agent/${agent.id}`);
    const binding = detail.voice?.followUps[0];
    if (!binding) throw new Error('No active follow-up');
    const edit = await request<AutomationStatus>('/v1/automations/prepare', {
      intent: 'edit',
      idempotencyKey: randomUUID(),
      target: detail.ref,
      component: { kind: 'follow_up', lineId: binding.lineId, triggerId: binding.triggerId },
      expectedRevision: binding.revision,
      candidate: {
        ...prepare.candidate,
        version: {
          ...prepare.candidate.version,
          description: 'Check the booking after a reception call.',
        },
      },
    });
    await accounts.checkJobDrafts(ws.id);
    await page.goto(`${accounts.url}${edit.statusPath}`);
    await expect(page.getByText('Applied', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
    expect(await accounts.owner`select id,status from job_triggers`).toEqual([
      { id: binding.triggerId, status: 'enabled' },
    ]);
    await page.goto(`${app}/automations/${agent.id}`);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page
      .getByRole('dialog', { name: /^Pause / })
      .getByRole('button', { name: 'Pause', exact: true })
      .click();
    await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    if (process.env.RETAINER_AUTOMATION_SCREENSHOTS)
      await page.screenshot({
        path: join(process.env.RETAINER_AUTOMATION_SCREENSHOTS, 'voice-pause-undo.png'),
      });
    await page.goto(`${app}/automations/${agent.id}?tab=setup&section=phone`);
    const after = page.getByRole('region', { name: 'Other automations after a call' });
    // The number and the after-call work are each said once.
    await expect(after.getByRole('link', { name: 'Check the booking' })).toHaveCount(1);
    await expect(after.getByRole('button', { name: 'Pause' })).toBeVisible();
    await expect(after.getByRole('button', { name: 'Remove' })).toBeVisible();
    if (process.env.RETAINER_AUTOMATION_SCREENSHOTS) {
      for (const [width, label] of [
        [1280, 'desktop'],
        [390, 'phone'],
      ] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.screenshot({
          path: join(process.env.RETAINER_AUTOMATION_SCREENSHOTS, `voice-how-${label}.png`),
          fullPage: true,
        });
      }
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
    await page.goto(`${app}/automations`);
    await expect(page.getByRole('list', { name: 'Automations' })).toContainText(
      /After the call:\s*Check the booking/,
    );
    for (const dir of ['ltr', 'rtl']) {
      await page.locator('html').evaluate((root, value) => root.setAttribute('dir', value), dir);
      for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: 860 });
        await expect
          .poll(() => page.locator('html').evaluate((root) => root.scrollWidth))
          .toBe(width);
      }
    }
    const list = '**/v1/automations?**';
    await page.route(list, (route) => route.abort());
    await page.reload();
    await expect(page.getByText('Couldn’t load automations')).toBeVisible();
    await page.unroute(list);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('list', { name: 'Automations' })).toContainText(
      /After the call:\s*Check the booking/,
    );
    const viewer = { name: 'Jordan', email: 'voice-viewer@example.test', sub: 'voice-viewer' };
    const [workspace] = await accounts.owner<
      { organization_id: string }[]
    >`select organization_id from workspaces where id=${ws.id}`;
    if (!workspace) throw new Error('Missing organization');
    await accounts.signIn(context, viewer);
    await setOrganizationMember(accounts.owner, {
      organization: workspace.organization_id,
      email: viewer.email,
      role: 'member',
    });
    await setWorkspaceMember(accounts.owner, {
      workspace: ws.id,
      email: viewer.email,
      role: 'viewer',
    });
    await page.goto(`${app}/automations/${agent.id}?tab=setup&section=phone`);
    await expect(
      page.getByRole('heading', { name: 'Other automations after a call' }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toHaveCount(0);
    await page.goto(`${accounts.url}/app/account`);
    await chooseAccountLanguage(page, 'he');
    await page.goto(`${app}/automations`);
    await expect(page.getByRole('list', { name: 'אוטומציות' })).toContainText(
      /אחרי השיחה:\s*Check the booking/,
    );
    expect(await accounts.owner`select id from jobs`).toEqual([]);
    await accounts.signIn(context, profile);
    const from = '+12025550123';
    await request('/v1/objects/person/records', {
      values: { name: { first: 'Dana' }, phones: { primary: { number: from } } },
    });
    expect((await accounts.call(ws.id, from, '+12025550137')).outcome).toBe('answered');
    const current = await request<AutomationDetail>(`/v1/automations/voice_agent/${agent.id}`);
    const control = current.controls?.find(({ action }) => action === 'remove_follow_up');
    if (!control) throw new Error('No follow-up control');
    const remove = { ...control, target: current.ref, idempotencyKey: randomUUID() };
    model.enqueue(
      tool('request_automation_change', remove),
      reply('One job is still running. Should it finish, or stop now?'),
    );
    await page.goto(`${app}/chat?new=automation`);
    await send(page, 'Remove the follow-up. Keep answering.');
    // The agent gets the counts back and asks here. Nothing changed, and no page opened.
    await expect(page.getByText('One job is still running.', { exact: false })).toBeVisible();
    expect(await accounts.owner`select id,status from job_triggers`).toEqual([
      { id: binding.triggerId, status: 'enabled' },
    ]);
    const review = await request<AutomationStatus>('/v1/automations/changes', {
      ...remove,
      live: 'stop',
    });
    const desktop = await browser.newContext({
      locale: 'en-US',
      viewport: { width: 1440, height: 900 },
      storageState: await context.storageState(),
    });
    const phone = await browser.newContext({
      locale: 'he-IL',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      storageState: await context.storageState(),
    });
    try {
      const desktopPage = await desktop.newPage();
      const phonePage = await phone.newPage();
      await Promise.all(
        [desktopPage, phonePage].map((p) => p.goto(`${accounts.url}${review.statusPath}`)),
      );
      const desktopReview = desktopPage.getByRole('region', { name: 'Remove follow-up' });
      const phoneReview = phonePage.getByRole('region', { name: 'הסרת מעקב' });
      await expect(desktopReview.getByText('1 in progress')).toBeVisible();
      await expect(phoneReview.getByRole('radio', { name: 'לאפשר למשימות להסתיים' })).toBeVisible();
      await expect(desktopReview.getByRole('radio', { name: 'Let them finish' })).not.toBeChecked();
      await expect(phonePage.locator('html')).toHaveAttribute('dir', 'rtl');
      expect(await phonePage.locator('html').evaluate((root) => root.scrollWidth)).toBe(390);
      const screenshots = process.env.RETAINER_AUTOMATION_SCREENSHOTS;
      if (screenshots) {
        await desktopReview.screenshot({ path: `${screenshots}/remove-follow-up-desktop.png` });
        await phoneReview.screenshot({ path: `${screenshots}/remove-follow-up-hebrew-mobile.png` });
      }
      await phoneReview.getByRole('radio', { name: 'לאפשר למשימות להסתיים' }).tap();
      await phoneReview.getByRole('button', { name: 'הסרת מעקב', exact: true }).tap();
      await expect(phoneReview.getByRole('status')).toHaveText('השינוי הוחל.');
      await phonePage.reload();
      await expect(phoneReview.getByRole('status')).toHaveText('השינוי הוחל.');
      await desktopPage.goto(`${app}/automations/${agent.id}?tab=setup&section=phone`);
      await desktopPage.getByRole('button', { name: 'Changes', exact: true }).click();
      await expect(desktopPage.getByText('Remove follow-up')).toBeVisible();
      expect((await accounts.call(ws.id, from, '+12025550137')).outcome).toBe('answered');
      expect(await accounts.owner`select id from jobs`).toHaveLength(1);
      expect(await accounts.owner`select id,status from job_triggers`).toEqual([
        { id: binding.triggerId, status: 'disabled' },
      ]);
      expect(
        await accounts.owner`select active_version_id from voice_agents where id=${agent.id}`,
      ).toEqual([{ active_version_id: agent.active_version_id }]);
      const after = await request<AutomationPage>('/v1/automations?filter=attention');
      expect(after.items.some(({ ref }) => ref.id === agent.id)).toBe(false);
    } finally {
      await desktop.close();
      await phone.close();
    }
  });
});

test('Schedule once survives reload, supports cancellation, and surfaces a missed start', async ({
  accounts,
  browser,
  context,
  page,
}) => {
  test.setTimeout(90_000);
  const [workspace] = await accounts.owner<{ id: string }[]>`
    select id from workspaces where slug='browser-jobs'`;
  if (!workspace) throw new Error('Missing the browser workspace');
  const app = `${accounts.url}/app/w/browser-jobs`;
  const request = workspaceRequest(context, accounts.url, workspace.id);
  const startAt = jobStartAtForInstant(new Date(Date.now() + 86_400_000), 'Asia/Jerusalem');
  const [cancelled, missed] = await Promise.all(
    ['Check the handoff', 'Check the second handoff'].map((name) =>
      request<JobDraftReference>('/v1/job-drafts', {
        kind: 'one_off',
        version: { ...version, name },
        input: {},
        startAt,
      }),
    ),
  );
  if (!cancelled || !missed) throw new Error('Missing prepared drafts');
  await accounts.checkJobDrafts(workspace.id);
  const assertLayout = async (surface: Page) => {
    for (const width of [320, 390, 1440]) {
      await surface.setViewportSize({ width, height: 860 });
      await expect
        .poll(() => surface.locator('html').evaluate((html) => html.scrollWidth))
        .toBe(width);
    }
  };
  const review = new URL(cancelled.reviewPath, accounts.url).href;
  await page.goto(review);
  await page.getByRole('link', { name: 'Open decision' }).click();
  await expect(page.getByRole('button', { name: 'Schedule start', exact: true })).toBeEnabled();
  await expect(page.getByText('Asia/Jerusalem', { exact: true })).toBeVisible();
  await expect(page.getByText(/Start before/)).toBeVisible();
  await expect(page.getByText(/Calls or messages may happen later/)).toBeVisible();
  await assertLayout(page);
  await captureState(page, 'schedule-once-review');
  await page.getByRole('button', { name: 'Schedule start', exact: true }).click();
  await expect(page.getByText('Scheduled', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('link', { name: 'Open', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Schedule start', exact: true })).toHaveCount(0);

  await page.goto(`${app}/automations?filter=active`);
  const row = page
    .getByRole('list', { name: 'Automations' })
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { name: 'Check the handoff', exact: true }) });
  await expect(row).toContainText('Scheduled');
  // The next start shows in the zone it was set in, named when it differs from the viewer's.
  const year = (at: Date) =>
    new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: startAt.timeZone }).format(at);
  const clock = new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    ...(year(new Date(startAt.at)) === year(new Date()) ? {} : { year: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
    timeZone: startAt.timeZone,
  }).format(new Date(startAt.at));
  await expect(row).toContainText(`${clock} ${startAt.timeZone}`);
  await assertLayout(page);
  await captureState(page, 'schedule-once-list');
  await row.getByRole('link', { name: 'Check the handoff', exact: true }).click();
  const jobMenu = page.getByRole('button', { name: 'More actions' });
  await expect(jobMenu).toBeVisible();
  await assertLayout(page);
  await captureState(page, 'schedule-once-job');
  await jobMenu.click();
  await page.getByRole('menuitem', { name: 'Cancel scheduled start…' }).click();
  await page
    .getByRole('dialog', { name: 'Cancel scheduled start?' })
    .getByRole('button', { name: 'Cancel scheduled start' })
    .click();
  await expect(page.getByRole('region', { name: 'Cancelled before it started' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Schedule again' })).toBeVisible();

  const rtl = await browser.newContext({ locale: 'he-IL', hasTouch: true });
  try {
    await accounts.signIn(rtl, profile);
    const hebrew = await rtl.newPage();
    await hebrew.goto(new URL(missed.reviewPath, accounts.url).href);
    await hebrew.getByRole('link', { name: 'פתיחת החלטה' }).click();
    await expect(hebrew.getByText(/התחלה לפני/)).toBeVisible();
    await assertLayout(hebrew);
    await captureState(hebrew, 'schedule-once-review-rtl');
    await hebrew.getByRole('button', { name: 'תזמון ההתחלה', exact: true }).click();
    await hebrew.getByRole('link', { name: 'פתיחה', exact: true }).click();
    const id = new URL(hebrew.url()).pathname.split('/').at(-1);
    await hebrew.getByRole('button', { name: 'פעולות נוספות' }).click();
    await expect(hebrew.getByRole('menuitem', { name: 'ביטול ההתחלה המתוזמנת…' })).toBeVisible();
    await accounts.owner`update jobs set started_at=clock_timestamp()-interval '2 hours',
      start_at=clock_timestamp()-interval '60 minutes', expires_at=clock_timestamp()+interval '23 hours'
      where id=${id ?? ''}`;
    await hebrew.goto(`${app}/automations`);
    const missedRow = hebrew
      .getByRole('list', { name: 'דורש טיפול' })
      .getByRole('heading', { name: 'Check the second handoff' })
      .getByRole('link');
    await expect(missedRow).toBeVisible();
    await expect(hebrew.getByRole('list', { name: 'דורש טיפול' })).toContainText(
      'החמיץ את מועד ההתחלה',
    );
    await assertLayout(hebrew);
    await captureState(hebrew, 'schedule-once-missed-list-rtl');
    await missedRow.click();
    await expect(hebrew.getByRole('button', { name: 'תזמון מחדש' })).toBeVisible();
    await assertLayout(hebrew);
    await captureState(hebrew, 'schedule-once-missed-job-rtl');
    const acknowledge = hebrew.getByRole('button', { name: 'אישור שמועד ההתחלה הוחמץ' });
    await acknowledge.click();
    await expect(acknowledge).toHaveCount(0);
    await hebrew.goto(`${app}/automations`);
    await expect(hebrew.getByRole('searchbox')).toBeVisible();
    await expect(hebrew.getByRole('list', { name: 'דורש טיפול' })).toHaveCount(0);
    expect(
      await accounts.owner`select state,runs_started from jobs where workspace_id=${workspace.id}
      order by state`,
    ).toEqual([
      { state: 'expired', runs_started: 0 },
      { state: 'stopped', runs_started: 0 },
    ]);
  } finally {
    await rtl.close();
  }

  const jobUrl = page.url();
  await jobMenu.click();
  await expect(page.getByRole('menuitem', { name: 'Delete permanently' })).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Archive', exact: true }).click();
  await expect(page.getByText('Applied', { exact: true })).toBeVisible();
  await page.goto(jobUrl);
  await jobMenu.click();
  await page.getByRole('menuitem', { name: 'Delete permanently', exact: true }).click();
  const deletion = page.getByRole('region', { name: 'Delete permanently' });
  const irreversible = deletion.getByRole('checkbox', {
    name: 'I understand this deletion is permanent.',
  });
  await expect(irreversible).not.toBeChecked();
  const screenshots = process.env.RETAINER_AUTOMATION_SCREENSHOTS;
  if (screenshots) await deletion.screenshot({ path: `${screenshots}/delete-one-off-job.png` });
  await irreversible.check();
  await deletion.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await expect(deletion.getByRole('status')).toHaveText('Change applied.');
  expect(await accounts.owner`select state from jobs where workspace_id=${workspace.id}`).toEqual([
    { state: 'expired' },
  ]);
});

test('Automations keeps filters across details and recovers from a failed read or role loss', async ({
  accounts,
  browser,
  context,
}) => {
  test.setTimeout(90_000);
  const [workspace] = await accounts.owner<{ id: string; organization_id: string }[]>`
    select id, organization_id from workspaces where slug='browser-jobs'`;
  if (!workspace) throw new Error('Missing the browser workspace');
  const member = await browser.newContext({ hasTouch: true });
  try {
    await accounts.signIn(member, named);
    await setOrganizationMember(accounts.owner, {
      organization: workspace.organization_id,
      email: named.email,
      role: 'member',
    });
    await setWorkspaceMember(accounts.owner, {
      workspace: workspace.id,
      email: named.email,
      role: 'editor',
    });
    const page = await member.newPage();
    const app = `${accounts.url}/app/w/browser-jobs`;
    const endpoint = '**/v1/automations?**';
    const empty = page.getByText('No active automations');
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(endpoint, async (route) => {
      await delayed;
      await route.abort();
    });
    try {
      await page.goto(`${app}/automations`);
      await expect(
        page
          .getByRole('region', { name: 'Automations' })
          .getByRole('status')
          .filter({ hasText: 'Loading automations…' }),
      ).toBeVisible();
      await expect(empty).toHaveCount(0);
      release();
      const error = page.getByRole('alert').filter({ hasText: 'Couldn’t load automations' });
      await expect(error).toBeVisible();
      await expect(empty).toHaveCount(0);
      await page.unroute(endpoint);
      await error.getByRole('button', { name: 'Try again' }).click();
      await expect(empty).toBeVisible();
    } finally {
      release();
      await page.unroute(endpoint);
    }

    const adminRequest = workspaceRequest(context, accounts.url, workspace.id);
    const memberRequest = workspaceRequest(member, accounts.url, workspace.id);
    const { record } = await memberRequest<{ record: { id: string } }>('/v1/objects/task/records', {
      values: { title: 'Customer handoff' },
    });
    const shared = await Promise.all(
      ['Visible shared plan', 'Archived shared plan'].map((row) =>
        adminRequest<JobDraftReference>('/v1/job-drafts', {
          kind: 'shared',
          version: { ...version, name: row },
        }),
      ),
    );
    const oneOff = await memberRequest<JobDraftReference>('/v1/job-drafts', {
      kind: 'one_off',
      version: { ...version, name: 'Visible one-off job' },
      focusRecordId: record.id,
      input: {},
      startAt: jobStartAtForInstant(new Date(Date.now() + 86_400_000), 'Asia/Jerusalem'),
    });
    await accounts.checkJobDrafts(workspace.id);
    for (const draft of shared) await adminRequest(`/v1/job-drafts/${draft.draftId}/approve`, {});
    const [, archived] = shared;
    if (!archived) throw new Error('Missing the plan to archive');
    await memberRequest(
      `/v1/job-plans/${archived.planId}/jobs`,
      {
        expectedVersionId: archived.versionId,
        focusRecordId: record.id,
        input: {},
      },
      { 'idempotency-key': randomUUID() },
    );
    await adminRequest(`/v1/job-plans/${archived.planId}/archive`, {});
    await page.goto(new URL(oneOff.reviewPath, accounts.url).href);
    await page.getByRole('link', { name: 'Open decision' }).click();
    await page.getByRole('button', { name: 'Schedule start', exact: true }).click();
    await expect(page.getByText('Scheduled', { exact: true })).toBeVisible();
    await page.goto(`${app}/automations`);
    await expect(page.getByRole('link', { name: /Visible shared plan/ })).toBeVisible();
    await expect(
      page.getByRole('listitem').filter({ hasText: 'Archived shared plan' }),
    ).toContainText('Once');
    await expect(page.getByRole('link', { name: /Visible one-off job/ })).toBeVisible();
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 780 });
      for (const dir of ['ltr', 'rtl']) {
        await page.locator('html').evaluate((html, direction) => {
          html.dir = direction;
        }, dir);
        expect(await page.locator('html').evaluate((html) => html.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
      }
    }
    await page.goto(`${accounts.url}/app/account`);
    await chooseAccountLanguage(page, 'he');
    await page.goto(`${app}/automations`);
    await expect(page.getByRole('heading', { name: 'אוטומציות' })).toBeVisible();
    await expect(page.getByRole('searchbox', { name: 'חיפוש אוטומציות' })).toBeVisible();
    await captureState(page, 'automations-workspace-hebrew');
    await page.goto(`${accounts.url}/app/account`);
    await chooseAccountLanguage(page, 'en');
    await page.goto(`${app}/automations`);
    await expect(page.getByRole('link', { name: /Visible one-off job/ })).toBeVisible();
    await page.setViewportSize({ width: 320, height: 568 });
    const heading = page.getByRole('heading', { name: 'Automations' });
    expect(await heading.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const status = page.getByRole('button', { name: /^Status / });
    const search = page.getByRole('searchbox', { name: 'Search automations' });
    const searchBox = await search.boundingBox();
    const statusBox = await status.boundingBox();
    // Search and Status share one row at the narrowest width.
    expect(
      Math.abs(
        (statusBox?.y ?? 0) +
          (statusBox?.height ?? 0) / 2 -
          ((searchBox?.y ?? 0) + (searchBox?.height ?? 0) / 2),
      ),
    ).toBeLessThan(2);
    await captureState(page, 'automations-workspace');
    await search.fill('Customer ');
    await expect(page).toHaveURL(/q=Customer(?:&|$)/);
    await expect(search).toHaveValue('Customer ');
    await search.press('End');
    await search.pressSequentially('handoff');
    await status.click();
    await page.getByRole('option', { name: 'Paused' }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get('filter')).toBe('paused');
    await status.click();
    await page.getByRole('option', { name: 'Active' }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe('Customer handoff');
    await expect.poll(() => new URL(page.url()).searchParams.get('filter')).toBe(null);
    await page.getByRole('link', { name: /Visible one-off job/ }).click();
    await page
      .getByRole('navigation', { name: 'Breadcrumb' })
      .getByRole('link', { name: 'Automations' })
      .click();
    await expect(search).toHaveValue('Customer handoff');
    await expect(page.getByRole('link', { name: /Visible one-off job/ })).toBeFocused();

    // A permission failure clears the previous view and exposes no empty-state claim.
    await page.route(endpoint, (route) =>
      route.fulfill({
        status: 403,
        json: {
          error: { code: 'forbidden', message: 'Access changed' },
        },
      }),
    );
    await status.click();
    await page.getByRole('option', { name: 'Completed' }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: 'Couldn’t load automations' }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: /Visible one-off job/ })).toHaveCount(0);
  } finally {
    await member.close();
  }
});

async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Message' }).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

test('renders the persisted one-off inline, refines it and remembers Start in a fresh browser', async ({
  accounts,
  page,
  context,
  browser,
}) => {
  const [workspace] = await accounts.owner<
    { id: string }[]
  >`select id from workspaces where slug='browser-jobs'`;
  if (!workspace) throw new Error('Missing the browser workspace');
  const workspaceId = workspace.id;
  const request = workspaceRequest(context, accounts.url, workspaceId);
  const { record } = await request<{ record: { id: string } }>('/v1/objects/task/records', {
    values: { title: 'Customer handoff' },
  });
  const initial = {
    kind: 'one_off',
    version,
    focusRecordId: record.id,
    input: { reason: 'Initial sample' },
  };
  accounts.anthropic?.enqueue(
    {
      blocks: [{ type: 'tool_use', id: 'toolu_1', name: 'prepare_job', input: initial }],
      stopReason: 'tool_use',
    },
    { blocks: [{ type: 'text', text: 'I drafted the handoff job.' }], stopReason: 'end_turn' },
  );
  await page.goto(`${accounts.url}/app/w/browser-jobs/automations`);
  await page.locator('header').getByRole('link', { name: 'New automation', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'New automation' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove Automation skill' })).toBeVisible();
  if (process.env.JOBS_SCREENSHOTS_DIR) {
    await page.setViewportSize({ width: 320, height: 760 });
    await page.screenshot({ path: join(process.env.JOBS_SCREENSHOTS_DIR, 'job-chat-phone.png') });
    await page.setViewportSize({ width: 1440, height: 1000 });
  }
  await send(page, 'Prepare a one-off job for this handoff.');
  const messages = page.getByRole('region', { name: 'Messages' });
  await expect(messages.getByText('I drafted the handoff job.')).toBeVisible();
  await expect(messages.getByText('Checking it')).toBeVisible();
  const firstLink = await messages.getByRole('link', { name: 'Details' }).getAttribute('href');
  const firstId = firstLink?.split('/').at(-1);
  if (!firstLink || !firstId) throw new Error('Missing the inline review link');
  await accounts.checkJobDrafts(workspaceId);
  await expect(messages.getByRole('button', { name: 'Start', exact: true })).toBeVisible();

  accounts.anthropic?.enqueue(
    {
      blocks: [
        {
          type: 'tool_use',
          id: 'toolu_2',
          name: 'prepare_job',
          input: {
            ...initial,
            version: {
              ...version,
              name: 'Revised handoff check',
              description: 'Checks the handoff once and stops when it is checked.',
              goal: 'Check the revised handoff',
            },
            input: { reason: 'Revised sample' },
            revisesDraftId: firstId,
          },
        },
      ],
      stopReason: 'tool_use',
    },
    { blocks: [{ type: 'text', text: 'I revised the handoff job.' }], stopReason: 'end_turn' },
  );
  await send(page, 'Revise the starting input.');
  await expect(messages.getByText('I revised the handoff job.')).toBeVisible();
  await expect(messages.getByRole('link', { name: 'Details' })).toHaveCount(2);
  await expect(messages.getByText('Replaced by a newer draft.')).toBeVisible();
  await expect(messages.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
  const revisedLink = await messages
    .getByRole('link', { name: 'Details' })
    .last()
    .getAttribute('href');
  if (!revisedLink) throw new Error('Missing the revised review link');
  await accounts.checkJobDrafts(workspaceId);
  const history = JSON.stringify(
    await accounts.owner`select content from mastra.mastra_messages
    where thread_id=${page.url().split('/').at(-1) ?? ''}`,
  );
  expect(history).toContain(firstId);
  expect(history).not.toContain('Revised sample');
  expect(history).not.toContain('export async function main');
  await page.goto(new URL(firstLink, accounts.url).href);
  await expect(page.getByText('Replaced by a newer draft.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Open the newer draft' }).click();
  await expect(
    page.getByRole('heading', { name: 'Revised handoff check', level: 1 }),
  ).toBeVisible();
  await expect(
    page.getByText('Checks the handoff once and stops when it is checked.'),
  ).toBeVisible();
  await expect(page.getByText('Check the revised handoff')).toBeVisible();
  await expect(page.getByText(/up to 1 run and 1 day\./)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Customer handoff' })).toBeVisible();
  await expect(page.getByText(/Revised sample/)).toBeVisible();
  // The code itself is for Agent view.
  await expect(page.getByText('Plan code')).toHaveCount(0);
  await selectViewLevel(page, 'Agent');
  await expect(page.getByText('Plan code')).toBeVisible();
  await selectViewLevel(page, 'Standard');

  await page.getByRole('button', { name: 'Dry run' }).click();
  await page.getByRole('textbox', { name: 'Reason (optional)' }).fill('Browser sample');
  await page.getByRole('button', { name: 'Try it' }).click();
  await expect(page.getByText('Trying it now…')).toBeVisible();
  expect(await accounts.runJobPreview(workspaceId)).toBe(true);
  await expect(page.getByText(/Nothing was sent\.$/)).toBeVisible();
  await page.getByRole('link', { name: 'Open decision' }).click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByText('Started just now.')).toBeVisible();
  expect(await accounts.owner`select input from jobs where workspace_id=${workspaceId}`).toEqual([
    { input: { reason: 'Revised sample' } },
  ]);

  const fresh = await browser.newContext();
  try {
    const review = await fresh.newPage();
    const url = new URL(revisedLink, accounts.url).href;
    await review.goto(url);
    await expect(review.getByRole('button', { name: /Google/ })).toBeVisible();
    await accounts.signIn(fresh, profile);
    await review.reload();
    await expect(review.getByText('Started.', { exact: true })).toBeVisible();
    await expect(review.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
    await review.getByRole('link', { name: 'Open', exact: true }).click();
    const menu = review.getByRole('button', { name: 'More actions' });
    await menu.click();
    await expect(review.getByRole('menuitem', { name: 'Make reusable' })).toBeVisible();
    if (process.env.JOBS_SCREENSHOTS_DIR)
      await review.screenshot({
        path: join(process.env.JOBS_SCREENSHOTS_DIR, 'job-make-reusable.png'),
      });
    await review.keyboard.press('Escape');
    await review.getByText('How it works', { exact: true }).click();
    await expect(review.getByText('Check the revised handoff')).toBeVisible();
    const jobId = new URL(review.url()).pathname.split('/').at(-1);
    const beforeReuse =
      await accounts.owner`select id,input,state from jobs where workspace_id=${workspaceId}`;
    const generalized = 'Check the selected record’s handoff and record the result.';
    accounts.anthropic?.enqueue(
      {
        blocks: [
          { type: 'tool_use', id: 'toolu_reuse', name: 'get_job_reuse_context', input: { jobId } },
        ],
        stopReason: 'tool_use',
      },
      { blocks: [{ type: 'text', text: generalized }], stopReason: 'end_turn' },
    );
    await menu.click();
    await review.getByRole('menuitem', { name: 'Make reusable' }).click();
    await expect(review.getByText(generalized)).toBeVisible();
    expect(JSON.stringify(accounts.anthropic?.requests.at(-1)?.body)).toContain(
      'Check the revised handoff',
    );
    expect(
      await accounts.owner`select id from job_plans where workspace_id=${workspaceId} and kind='shared'`,
    ).toEqual([]);
    accounts.anthropic?.enqueue(
      {
        blocks: [
          {
            type: 'tool_use',
            id: 'toolu_shared',
            name: 'prepare_job',
            input: {
              kind: 'shared',
              version: { ...version, name: 'Check a handoff', goal: generalized },
            },
          },
        ],
        stopReason: 'tool_use',
      },
      {
        blocks: [{ type: 'text', text: 'The shared draft is ready for review.' }],
        stopReason: 'end_turn',
      },
    );
    await send(review, 'Yes, prepare that shared draft.');
    await expect(review.getByText('The shared draft is ready for review.')).toBeVisible();
    expect(
      await accounts.owner`select id from job_plans where workspace_id=${workspaceId} and kind='shared'`,
    ).toHaveLength(1);
    expect(
      await accounts.owner`select id,input,state from jobs where workspace_id=${workspaceId}`,
    ).toEqual(beforeReuse);
    await review.goto(`${accounts.url}/app/w/browser-jobs/automations`);
    await expect(review.getByText('Revised handoff check')).toBeVisible();
  } finally {
    await fresh.close();
  }
});

test('requests an owner’s access and publishes changed start rules once', async ({
  accounts,
  page,
  context,
  browser,
}) => {
  const [workspace] = await accounts.owner<{ id: string; organization_id: string }[]>`
    select id,organization_id from workspaces where slug='browser-jobs'`;
  if (!workspace) throw new Error('Missing the browser workspace');
  const { id: workspaceId, organization_id: org } = workspace;
  const request = workspaceRequest(context, accounts.url, workspaceId);
  const member = await browser.newContext();
  try {
    await accounts.signIn(member, named);
    await setOrganizationMember(accounts.owner, {
      organization: org,
      email: named.email,
      role: 'member',
    });
    await setWorkspaceMember(accounts.owner, {
      workspace: workspaceId,
      email: named.email,
      role: 'editor',
    });
    const [namedMember] = await accounts.owner<
      { id: string }[]
    >`select id from users where email=${named.email}`;
    const [task] = await accounts.owner<{ id: string }[]>`select id from object_types
      where workspace_id=${workspaceId} and name_singular='task'`;
    if (!namedMember || !task) throw new Error('Missing the named member or the task type');
    const memberId = namedMember.id;
    const taskType = task.id;
    const base = await request<JobDraftReference>('/v1/job-drafts', {
      kind: 'shared',
      version: { ...version, recordAction: { objectTypeId: taskType, label: 'Check handoff' } },
    });
    await accounts.checkJobDrafts(workspaceId);
    await request(`/v1/job-drafts/${base.draftId}/approve`, {});
    const planPath = `${accounts.url}/app/w/browser-jobs/jobs/plans/${base.planId}`;
    await page.goto(planPath);
    await expect(page.getByRole('heading', { name: 'Check this handoff', level: 1 })).toBeVisible();
    accounts.anthropic?.enqueue(
      {
        blocks: [
          {
            type: 'tool_use',
            id: 'toolu_edit',
            name: 'get_job_plan_for_edit',
            input: { planId: base.planId },
          },
        ],
        stopReason: 'tool_use',
      },
      { blocks: [{ type: 'text', text: 'What should we change?' }], stopReason: 'end_turn' },
    );
    await page.getByRole('button', { name: 'Edit with agent' }).click();
    await expect(
      page.getByRole('complementary', { name: 'Check this handoff chat' }),
    ).toBeVisible();
    await send(page, 'Help me change the handoff plan.');
    await expect(page.getByText('What should we change?')).toBeVisible();
    const modelRequest = JSON.stringify(accounts.anthropic?.requests.at(-1)?.body);
    expect(modelRequest).toContain(base.planId);
    expect(modelRequest).toContain(base.versionId);
    expect(modelRequest).toContain('export async function main');
    const [attached] = await accounts.owner<
      { chat_id: string }[]
    >`select chat_id from job_plans where id=${base.planId}`;
    const stored = JSON.stringify(
      await accounts.owner`select content from mastra.mastra_messages where thread_id=${attached?.chat_id ?? ''}`,
    );
    expect(stored).toContain('Help me change the handoff plan.');
    expect(stored).not.toContain('export async function main');

    const target = await request<AutomationDetail>(`/v1/automations/plan/${base.planId}`);
    const prepared = await request<AutomationStatus>('/v1/automations/prepare', {
      intent: 'edit',
      target: target.ref,
      component: { kind: 'plan' },
      expectedRevision: target.revision,
      idempotencyKey: randomUUID(),
      candidate: {
        kind: 'shared',
        version: {
          ...version,
          name: 'Check handoffs every day',
          goal: 'Check handoffs every day',
          recordAction: { objectTypeId: taskType, label: 'Check handoff' },
          grantCeiling: {
            ...version.grantCeiling,
            triggerMember: { userId: memberId, accounts: [] },
          },
        },
      },
      routing: {
        kind: 'replace',
        pending: 'drain',
        triggers: [{ mode: 'start', source: { kind: 'schedule', cron: '0 8 * * *' } }],
      },
    });
    const step = prepared.steps.find(({ kind }) => kind === 'job');
    if (!step?.draftId || !step.revisionId || !step.ref) throw new Error('Missing edit draft');
    const draft = { draftId: step.draftId, versionId: step.revisionId, planId: step.ref.id };
    await accounts.checkJobDrafts(workspaceId);
    const decisionPath = new URL(prepared.statusPath, accounts.url).href;
    await page.goto(decisionPath);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole('heading', { name: /Check handoffs every day/ })).toBeVisible();
    await expect(page.getByText('Nothing here to try it on yet.')).toBeVisible();
    await expect(page.getByText(/Dry run ·|queued/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Apply changes' })).toHaveCount(0);
    const reviewShots = process.env.RETAINER_AUTOMATION_SCREENSHOTS;
    if (reviewShots) await page.screenshot({ path: join(reviewShots, 'decision-phone.png') });
    await page
      .getByRole('button', { name: `Ask ${isolatedName('Riley Chen')} for access`, exact: true })
      .click();
    await expect(
      page.getByText(`Waiting for ${isolatedName('Riley Chen')}`, { exact: true }),
    ).toBeVisible();

    const consent = await member.newPage();
    await consent.goto(`${accounts.url}/app/w/browser-jobs/`);
    const homeAccess = consent.getByRole('region', { name: 'Account access to allow' });
    await expect(
      homeAccess.getByRole('heading', { name: 'Check handoffs every day' }),
    ).toBeVisible();
    if (reviewShots) {
      const original = consent.viewportSize();
      await homeAccess.screenshot({ path: join(reviewShots, 'home-access-request.png') });
      await consent.setViewportSize({ width: 390, height: 844 });
      await homeAccess.screenshot({ path: join(reviewShots, 'home-access-request-mobile.png') });
      if (original) await consent.setViewportSize(original);
    }
    await selectViewLevel(consent, 'Simple');
    await consent.goto(`${accounts.url}/app/w/browser-jobs/`);
    await expect(consent.getByRole('heading', { name: /Needs you ·/ })).toBeVisible();
    await expect(
      homeAccess.getByRole('heading', {
        name: /Allow this automation to use your account.*Check handoffs every day/,
      }),
    ).toBeVisible();
    await homeAccess.getByRole('link', { name: 'Review access' }).click();
    await expect(consent).toHaveURL(decisionPath);
    await selectViewLevel(consent, 'Standard');
    await consent.goto(`${accounts.url}/app/w/browser-jobs/automations`);
    const approvalQueue = consent
      .getByRole('list', { name: 'Needs you' })
      .getByRole('listitem')
      .filter({ has: consent.getByRole('heading', { name: 'Check this handoff' }) });
    await expect(approvalQueue).toHaveCount(1);
    await approvalQueue.getByRole('link', { name: 'Review access' }).click();
    await expect(consent).toHaveURL(decisionPath);
    await expect(consent.getByRole('button', { name: 'Apply changes' })).toHaveCount(0);
    await expect(consent.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
    if (reviewShots)
      await consent.screenshot({ path: `${reviewShots}/follow-up-allow-access.png` });
    await consent.getByRole('button', { name: 'Allow', exact: true }).click();
    await expect(consent.getByRole('button', { name: 'Allow', exact: true })).toHaveCount(0);
    await page.reload();
    await expect(page.getByText('Applied', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Apply changes', exact: true })).toHaveCount(0);
    expect(
      await accounts.owner`select active_version_id from job_plans where id=${draft.planId}`,
    ).toEqual([{ active_version_id: draft.versionId }]);
    await page.goto(planPath);
    await page.getByRole('button', { name: 'Run now' }).click();
    await expect(page.getByRole('link', { name: 'Open', exact: true })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.goto(
      `${accounts.url}/app/w/browser-jobs/automations/${base.planId}?tab=setup&section=starts`,
    );
    await page.getByRole('button', { name: 'Turn off', exact: true }).click();
    await expect(page.getByText('Applied', { exact: true })).toBeVisible();
    await expect(page.getByText('Every day at 8:00').first()).toBeVisible();
    if (reviewShots)
      await page.screenshot({ path: join(reviewShots, 'trigger-off-with-undo.png') });
    await page
      .getByRole('region', { name: 'Automation change applied' })
      .getByRole('button', { name: 'Undo' })
      .click();
    await expect(page.getByText('Undone', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Turn off', exact: true })).toBeVisible();
    expect(await request<JobDraftReview>(`/v1/job-drafts/${draft.draftId}/review`)).toMatchObject({
      proposals: [{ triggerId: expect.any(String) }],
    });

    const { record } = await request<{ record: { id: string } }>('/v1/objects/task/records', {
      values: { title: 'Bulk handoff' },
    });
    const bulk = await request<JobBulkReviewLink>(
      `/v1/job-plans/${draft.planId}/jobs/bulk-reviews`,
      {
        expectedVersionId: draft.versionId,
        recordIds: [record.id],
        input: {},
      },
    );
    await page.goto(new URL(bulk.path, accounts.url).href);
    await expect(page.getByText('Bulk handoff', { exact: true })).toBeVisible();
    const reason = 'Check the delivery schedule before sending more reminders.';
    await pauseForIncident(
      accounts.owner,
      { id: workspaceId, slug: 'browser-jobs', name: 'Browser Jobs' },
      base.planId,
      reason,
    );
    await page.goto(planPath);
    await expect(page.getByText(reason, { exact: false })).toBeVisible();
    const screenshots = process.env.RETAINER_CLI_SCREENSHOTS;
    if (screenshots) {
      await page.screenshot({ path: join(screenshots, 'incident-phone.png') });
      await page.setViewportSize({ width: 1200, height: 800 });
      await page.screenshot({ path: join(screenshots, 'incident.png') });
    }
  } finally {
    await member.close();
  }
});

test('the built CLI and CLI Chat use the same Jobs review through a real workspace login', async ({
  page,
  accounts,
}) => {
  const [workspace] = await accounts.owner<{ id: string; slug: string }[]>`
    select id,slug from workspaces where slug='browser-jobs'`;
  if (!workspace) throw new Error('Missing the browser workspace');
  const config = await mkdtemp(join(tmpdir(), 'retainer-jobs-authoring-cli-'));
  const bin =
    process.env.RETAINER_TEST_CLI_PATH ??
    fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));
  const invoke = promisify(execFile);
  const sequence = ['--workspace', workspace.slug];
  async function run(args: string[], status = 0, input?: unknown) {
    const child = invoke(process.execPath, [bin, '--server', accounts.url, ...args], {
      env: { ...process.env, BROWSER: '/usr/bin/true', XDG_CONFIG_HOME: config },
      timeout: 12_000,
    });
    if (input !== undefined) child.child.stdin?.end(JSON.stringify(input));
    const result = await child.then(
      ({ stdout }) => ({ code: 0, stdout }),
      (error: { code: number; stdout: string }) => error,
    );
    expect(result.code, result.stdout).toBe(status);
    return result.stdout.trim();
  }
  try {
    const login = JSON.parse(await run(['login'], 6)) as { id: string; url: string };
    await page.goto(login.url);
    await page.getByRole('button', { name: 'Allow connection' }).click();
    await expect(page.getByRole('heading', { name: 'Retainer CLI is connected' })).toBeVisible();
    await run(['wait', login.id]);
    expect(
      JSON.parse(await run(['automation', 'list', '--filter', 'setups', ...sequence])),
    ).toMatchObject({ result: { setups: [] } });
    const elevation = JSON.parse(await run(['elevate', ...sequence], 6)) as {
      id: string;
      url: string;
    };
    await page.goto(elevation.url);
    await page.getByRole('button', { name: 'Allow', exact: true }).click();
    await expect(page.getByText('Allowed. Return to the terminal.')).toBeVisible();
    await run(['wait', elevation.id]);

    const candidate = {
      intent: 'create',
      candidate: { kind: 'one_off', version, input: { reason: 'CLI automation sample' } },
    };
    const key = randomUUID();
    const stageAutomation = async () =>
      JSON.parse(
        await run(
          ['automation', 'prepare', '--file', '-', '--idempotency-key', key, ...sequence],
          0,
          candidate,
        ),
      ).result as AutomationStatus;
    const setup = await stageAutomation();
    expect(await stageAutomation()).toEqual(setup);
    expect(
      JSON.parse(await run(['automation', 'list', '--filter', 'setups', ...sequence])),
    ).toMatchObject({ result: { setups: [{ requestId: setup.requestId }] } });
    expect(
      JSON.parse(await run(['automation', 'status', setup.requestId, ...sequence])),
    ).toMatchObject({ result: { requestId: setup.requestId } });
    await accounts.checkJobDrafts(workspace.id);
    const started = JSON.parse(
      await run(['automation', 'status', setup.requestId, ...sequence]),
    ).result;
    expect(started).toMatchObject({ applied: true, undo: { id: setup.requestId } });

    const stage = async (input: object) =>
      JSON.parse(
        await run(['job-plan', 'prepare', '--file', '-', ...sequence], 0, input),
      ) as JobDraftReference;
    const base = await stage({ kind: 'shared', version });
    expect(base.validation.status).toBe('pending');
    await accounts.checkJobDrafts(workspace.id);
    await page.goto(new URL(base.reviewPath, accounts.url).href);
    await page.getByRole('link', { name: 'Open decision' }).click();
    await page.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(page.getByText('On since just now.')).toBeVisible();
    const lookup = JSON.parse(
      await run(['job-plan', 'show', base.planId, '--for-edit', ...sequence]),
    ) as { result: JobPlanAuthoring };
    expect(lookup.result.activeVersionId).toBe(base.versionId);
    const edit = await stage({
      kind: 'shared',
      target: { planId: base.planId, expectedActiveVersionId: lookup.result.activeVersionId },
      version: { ...lookup.result.definition, goal: 'Review the next handoff' },
    });
    await accounts.checkJobDrafts(workspace.id);
    const preview = JSON.parse(
      await run(
        ['job-plan', 'preview', edit.planId, edit.versionId, '--file', '-', ...sequence],
        0,
        { input: { reason: 'CLI sample' } },
      ),
    ) as { result: JobPreviewReport };
    expect(await accounts.runJobPreview(workspace.id)).toBe(true);
    expect(
      JSON.parse(
        await run([
          'job-plan',
          'preview-status',
          edit.planId,
          edit.versionId,
          preview.result.id,
          ...sequence,
        ]),
      ),
    ).toMatchObject({ result: { status: 'complete', versionId: edit.versionId } });
    expect(
      JSON.parse(await run(['job-plan', 'draft-status', edit.draftId, ...sequence])),
    ).toMatchObject({ validation: { status: 'valid' }, reviewPath: edit.reviewPath });

    accounts.anthropic?.enqueue(
      {
        blocks: [
          {
            type: 'tool_use',
            id: 'toolu_cli',
            name: 'prepare_job',
            input: {
              kind: 'one_off',
              version,
              input: { reason: 'CLI Chat starting input' },
            },
          },
        ],
        stopReason: 'tool_use',
      },
      { blocks: [{ type: 'text', text: 'Open the Job draft review.' }], stopReason: 'end_turn' },
    );
    const chat = await run([
      'agent',
      'chat',
      '--message',
      'Prepare a one-off handoff job',
      ...sequence,
    ]);
    const output = chat
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((chunk) => chunk.type === 'tool-output-available' && chunk.output?.reviewPath)
      ?.output as JobDraftReference | undefined;
    if (!output) throw new Error('The CLI Chat did not return a review link');
    expect(output.validation.status).toBe('pending');
    await accounts.checkJobDrafts(workspace.id);
    await page.goto(new URL(output.reviewPath, accounts.url).href);
    await expect(page.getByText('CLI Chat starting input', { exact: false })).toBeVisible();
    await page.getByRole('link', { name: 'Open decision' }).click();
    await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeVisible();

    const detail = JSON.parse(await run(['automation', 'show', `plan:${base.planId}`, ...sequence]))
      .result as AutomationDetail;
    const pause = detail.controls?.find(({ action }) => action === 'pause');
    if (!pause) throw new Error('Missing the plan pause control');
    const change = { ...pause, target: detail.ref, idempotencyKey: randomUUID() };
    accounts.anthropic?.enqueue(
      tool('request_automation_change', change),
      reply('Open Retainer to review the plan pause.'),
    );
    const chatChange = await run(['agent', 'chat', '--message', 'Pause this plan', ...sequence]);
    const prepared = chatChange
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((chunk) => chunk.type === 'tool-output-available' && chunk.output?.change)?.output as
      | AutomationStatus
      | undefined;
    if (!prepared) throw new Error('The CLI Chat did not return a change review');
    expect(prepared).toMatchObject({
      applied: true,
      change: { action: 'pause', state: 'applied' },
    });
    expect(
      JSON.parse(await run(['automation', 'change', '--file', '-', ...sequence], 0, change)).result,
    ).toMatchObject({ requestId: prepared.requestId, revision: prepared.revision });
    await page.goto(new URL(prepared.statusPath, accounts.url).href);
    await expect(page.getByText('Applied', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
    expect(
      JSON.parse(await run(['automation', 'status', prepared.requestId, ...sequence])).result,
    ).toMatchObject({ change: { state: 'applied', receipt: { state: 'paused' } }, decisions: [] });
    expect(JSON.parse(await run(['undo', prepared.requestId, ...sequence])).result).toMatchObject({
      undone: true,
    });
    expect(
      JSON.parse(await run(['automation', 'status', prepared.requestId, ...sequence])).result,
    ).toMatchObject({ undone: true });
  } finally {
    await rm(config, { recursive: true, force: true });
  }
});

test('turns on a new automation in its chat, keeps its thread and applies a later edit with Undo', async ({
  accounts,
  page,
  context,
}) => {
  const [workspace] = await accounts.owner<
    { id: string }[]
  >`select id from workspaces where slug='browser-jobs'`;
  if (!workspace || !accounts.anthropic) throw new Error('Missing automation fixture');
  const app = `${accounts.url}/app/w/browser-jobs`;
  const screenshots = process.env.RETAINER_AUTOMATION_SCREENSHOTS;
  const request = workspaceRequest(context, accounts.url, workspace.id);
  const original = {
    ...version,
    name: 'Appointment reminder',
    grantCeiling: { ...version.grantCeiling, model: true },
    goal: 'Remind 24 hours before an appointment',
    limits: { ...version.limits, maxRuns: 3 },
  };
  await page.goto(`${app}/automations`);
  await expect(page.getByRole('link', { name: 'New automation', exact: true })).toHaveCount(1);
  if (screenshots) await page.screenshot({ path: join(screenshots, 'empty-automations.png') });
  await page.getByRole('link', { name: 'New automation', exact: true }).click();
  accounts.anthropic.enqueue(
    tool('prepare_automation', {
      request: {
        intent: 'create',
        idempotencyKey: randomUUID(),
        candidate: { kind: 'shared', version: original },
        note: 'Initial reminder',
      },
    }),
    reply('The reminder is ready.'),
  );
  await send(page, 'Remind patients 24 hours before their appointments.');
  await expect(page.getByText('The reminder is ready.')).toBeVisible();
  const chatId = page.url().split('/').at(-1);
  await accounts.checkJobDrafts(workspace.id);
  const pending = (await request<AutomationPage>('/v1/automations?filter=setups')).setups?.[0];
  if (!pending) throw new Error('Missing automation request');
  await expect
    .poll(
      async () =>
        (await request<AutomationStatus>(`/v1/automations/requests/${pending.requestId}/status`))
          .preview?.state,
    )
    .toBe('queued');
  while (await accounts.runJobPreview(workspace.id)) {
    /* Run each sampled job. */
  }
  await accounts.checkJobDrafts(workspace.id);
  const live = page.getByRole('region', { name: 'Automation change applied' });
  await expect(live).toContainText('On · Initial reminder');
  await expect(live.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0);
  if (screenshots) await page.screenshot({ path: join(screenshots, 'inline-live.png') });
  await live.getByRole('link', { name: 'Open automation' }).click();
  await expect(page).toHaveURL(/\/automations\/[0-9a-f-]{36}/);
  const planId = new URL(page.url()).pathname.split('/').at(-1);
  const panel = page.getByRole('complementary', { name: 'Appointment reminder chat' });
  await expect(panel.getByText('The reminder is ready.')).toBeVisible();
  if (screenshots) await page.screenshot({ path: join(screenshots, 'live-plan-chat.png') });
  const [attached] = await accounts.owner<
    { chat_id: string }[]
  >`select chat_id from job_plans where id=${planId ?? ''}`;
  expect(attached?.chat_id).toBe(chatId);
  const toggle = page.getByRole('button', { name: 'Edit with agent' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  // It slides out without making the page scroll sideways.
  await expect(panel).toHaveCSS('animation-name', 'sheet-out');
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBe(1440);
  await expect(panel).toBeHidden();
  await toggle.click();
  await expect(panel.getByText('The reminder is ready.')).toBeVisible();
  // On a phone the chat covers the page's button, so it carries the same one.
  await page.setViewportSize({ width: 390, height: 844 });
  await panel.getByRole('button', { name: 'Edit with agent' }).click();
  await expect(panel).toBeHidden();
  await toggle.click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(panel.getByRole('button', { name: 'Edit with agent' })).toBeHidden();
  await expect(panel.getByText('The reminder is ready.')).toBeVisible();
  const detail = await request<AutomationDetail>(`/v1/automations/plan/${planId}`);
  accounts.anthropic.enqueue(
    tool('prepare_automation', {
      request: {
        intent: 'edit',
        target: detail.ref,
        component: { kind: 'plan' },
        expectedRevision: detail.revision,
        idempotencyKey: randomUUID(),
        candidate: {
          kind: 'shared',
          version: { ...original, goal: 'Remind 48 hours before an appointment' },
        },
        note: 'Moved to 48 hours',
      },
    }),
    reply('I prepared the timing change.'),
  );
  await send(page, 'Send it 48 hours before instead.');
  await expect(panel.getByText('I prepared the timing change.')).toBeVisible();
  await accounts.checkJobDrafts(workspace.id);
  const applied = panel
    .getByRole('region', { name: 'Automation change applied' })
    .filter({ hasText: 'Moved to 48 hours' });
  await expect(applied.getByText('Applied', { exact: true })).toBeVisible();
  await expect(applied.getByRole('button', { name: 'Undo' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Apply changes' })).toHaveCount(0);
  if (screenshots) {
    await page.screenshot({ path: join(screenshots, 'applied-with-undo.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('html').evaluate((root) => root.setAttribute('dir', 'rtl'));
    await page.screenshot({ path: join(screenshots, 'automation-chat-mobile-rtl.png') });
    await page.locator('html').evaluate((root) => root.setAttribute('dir', 'ltr'));
    await page.setViewportSize({ width: 1440, height: 1000 });
  }
  await applied.getByRole('button', { name: 'Undo' }).click();
  await expect(panel.getByText('Undone', { exact: true })).toBeVisible();
  expect(
    await accounts.owner`select active_version_id from job_plans where id=${planId ?? ''}`,
  ).toEqual([{ active_version_id: detail.plan?.plan.activeVersionId }]);
  expect(
    await accounts.owner`select id from agent_sessions where workspace_id=${workspace.id}`,
  ).toHaveLength(1);
  await page.keyboard.press('ControlOrMeta+k');
  const command = page.getByRole('option', { name: 'New automation', exact: false });
  await expect(command).toBeVisible();
  if (screenshots) await page.screenshot({ path: join(screenshots, 'new-automation-command.png') });
  await command.click();
  await expect(page.getByRole('heading', { name: 'New automation' })).toBeVisible();
});
