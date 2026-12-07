import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Page } from '@playwright/test';
import { parseRoutineFlow } from '@retainer/shared';
import { callTool } from '../test/helpers/app.js';
import { expect, test } from './fixtures.js';
import { openWorkspacePage, signIn, submitKey } from './helpers.js';

const SOURCE = '5f0c2a1e-0000-4000-8000-000000000001';
const PREVIEW = 'a41e2a1e-0000-4000-8000-000000000002';
const ROUTINE = 'b51e2a1e-0000-4000-8000-000000000003';
const fence = {
  source: SOURCE,
  preview: PREVIEW,
  name: 'Thank-you task for won deals',
  description: 'When a deal moves to Won, create a task for its owner to send a thank-you note.',
  summary: "Creates one task for the deal's owner.",
  report: { verdict: 'full', gaps: [] },
};
const flow = [
  { id: 'read', kind: 'read', label: 'Read the deal owner', next: [{ to: 'owner' }] },
  {
    id: 'owner',
    kind: 'decision',
    label: 'Does the deal have an owner?',
    next: [
      { to: 'task', label: 'Yes' },
      { to: 'skip', label: 'No' },
    ],
  },
  { id: 'task', kind: 'write', label: 'Create a thank-you task', next: [{ to: 'done' }] },
  { id: 'skip', kind: 'end', label: 'Leave the deal alone', next: [] },
  { id: 'done', kind: 'end', label: 'Finish', next: [] },
];
const draftText = (value: object) =>
  `Here’s the routine.\n\n\`\`\`retainer-routine\n${JSON.stringify(value)}\n\`\`\``;
const run = {
  id: 'run-1',
  routineId: null,
  versionId: null,
  mode: 'dry',
  trigger: 'preview',
  recordId: null,
  status: 'succeeded',
  code: null,
  attempt: 1,
  at: new Date().toISOString(),
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  expiresAt: null,
  initiatedBy: null,
  modelCalls: 0,
  output: null,
  calls: [
    {
      position: 1,
      operation: 'record.create',
      state: 'reported',
      code: null,
      differs: false,
      recordId: null,
    },
  ],
};
const draft = (over: object = {}) => ({
  sourceId: SOURCE,
  manifest: {
    when: { kind: 'record', object: 'deal', on: ['updated'], fields: ['stage'] },
    if: { stage: { eq: 'Won' } },
    uses: { tools: [], model: false },
  },
  code: 'export async function main() {\n  // creates the task\n}',
  facts: [
    "Runs when a deal's Stage changes.",
    'Only when the deal matches: Stage is "Won".',
    'Writes as an agent.',
  ],
  ok: true,
  problems: [],
  count: { kind: 'record', value: 4 },
  preview: { available: true, done: true, runs: [run] },
  proposals: [],
  ...over,
});

/** Stubs the draft route and counts what the card asks for: it never starts a dry run. */
async function stubRoutes(page: Page, answer: () => object) {
  const seen = { drafts: 0, previews: 0, proposed: [] as unknown[] };
  await page.route('**/v1/routines/drafts/**', async (route) => {
    seen.drafts++;
    await route.fulfill({ json: answer() });
  });
  await page.route('**/v1/routines/preview', async (route) => {
    seen.previews++;
    await route.fulfill({ status: 500, json: {} });
  });
  await page.route('**/v1/routines', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    seen.proposed.push(route.request().postDataJSON());
    await route.fulfill({
      status: 201,
      json: { routineId: ROUTINE, versionId: 'v1', number: 1 },
    });
  });
  return seen;
}

async function ask(
  page: Page,
  retainer: { url: string; createLegacyChat: (key: string) => Promise<string> },
  key: string,
  text: string,
) {
  const id = await retainer.createLegacyChat(key);
  await signIn(page, retainer.url, key);
  await page.goto(`${retainer.url}/app/chat/${id}`);
  await send(page, text);
}

async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Message' }).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

let toolCall = 0;
/** Queues one model turn: a tool call, then the agent's reply. */
function answerWith(
  retainer: { anthropic?: import('../../agent/test/fake-anthropic.js').FakeAnthropic | undefined },
  name: string,
  input: object,
  text: string,
) {
  retainer.anthropic?.enqueue({
    blocks: [{ type: 'tool_use', id: `toolu_${name}_${++toolCall}`, name, input }],
    stopReason: 'tool_use',
  });
  retainer.anthropic?.enqueue({ blocks: [{ type: 'text', text }], stopReason: 'end_turn' });
}

test.describe('routines built in chat', () => {
  test.use({ agentFixture: true, routineFixture: true, workspaceTemplate: 'sales' });

  test('keeps the reader in place while a draft card loads below them', async ({
    page,
    retainer,
  }) => {
    let releaseCard!: () => void;
    const card = new Promise<void>((resolve) => {
      releaseCard = resolve;
    });
    await page.route('**/v1/routines/drafts/**', async (route) => {
      await card;
      await route.fulfill({ json: draft() });
    });
    const introduction = Array.from({ length: 45 }, (_, i) => `Preparation step ${i + 1}.`).join(
      '\n\n',
    );
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: `${introduction}\n\n${draftText({ ...fence, flow })}` }],
      stopReason: 'end_turn',
    });
    const requested = page.waitForRequest('**/v1/routines/drafts/**');
    await ask(page, retainer, retainer.keys.user, 'Thank won deals.');
    await requested;
    const messages = page.getByRole('region', { name: 'Messages' });
    await messages.focus();
    await page.keyboard.press('End');
    await expect.poll(() => messages.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press('Home');
    await expect.poll(() => messages.evaluate((el) => el.scrollTop)).toBe(0);
    releaseCard();
    await expect(messages.getByRole('heading', { name: fence.name, exact: true })).toBeAttached();
    await expect(messages.getByRole('region', { name: "Retainer's facts" })).toContainText(
      "Runs when a deal's Stage changes.",
    );
    await expect(messages.getByText('Preparation step 1.', { exact: true })).toBeInViewport();
    await page.getByRole('button', { name: 'Scroll to the latest message' }).click();
    await expect(messages.getByRole('button', { name: 'Propose', exact: true })).toBeInViewport();
  });

  test('shows Retainer’s facts, the agent’s words and the stored dry run, then proposes as the person', async ({
    page,
    retainer,
  }) => {
    let proposals: object[] = [];
    const seen = await stubRoutes(page, () => draft({ proposals }));
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: draftText({ ...fence, flow }) }],
      stopReason: 'end_turn',
    });
    const previewSignal = page.waitForResponse((response) =>
      response.url().endsWith('/v1/feature-activity'),
    );
    await ask(page, retainer, retainer.keys.user, 'Thank won deals.');
    await expect(page.getByRole('heading', { name: fence.name, exact: true })).toBeVisible();
    const facts = page.getByRole('region', { name: "Retainer's facts" });
    await expect(facts).toContainText("Runs when a deal's Stage changes.");
    await expect(page.getByRole('region', { name: "The agent's summary" })).toContainText(
      fence.summary,
    );
    const flowToggle = page.getByText('Show routine flow', { exact: true });
    const chart = page.getByRole('region', { name: 'Routine flow' });
    await expect(chart).toHaveCount(0);
    await flowToggle.click();
    await expect(chart.getByText('Only when the deal matches: Stage is "Won".')).toBeVisible();
    await expect(chart.getByRole('heading', { name: 'Written by the agent' })).toBeVisible();
    await expect(chart.getByRole('list', { name: 'Routine steps' })).toContainText(
      'No → Leave the deal alone',
    );
    const branch = chart.getByText('Yes', { exact: true });
    await expect(branch).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    await expect(branch).toBeVisible();
    expect(await chart.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(
      (await chart.boundingBox())?.width ?? 0,
    );
    await page.setViewportSize({ width: 320, height: 844 });
    await expect(branch).toHaveCount(0);
    await expect(chart.getByText('No → Leave the deal alone', { exact: true })).toBeVisible();
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1440, height: 1000 });
    const dry = page.getByRole('region', { name: 'Dry run', exact: true });
    await expect(dry).toContainText('4 changes in the last 30 days matched the trigger');
    await expect(dry.getByRole('status').getByText('Passed', { exact: true })).toBeVisible();
    const details = dry.getByText('Show dry-run details', { exact: true });
    await expect(dry.getByRole('list', { name: 'Dry run calls' })).toHaveCount(0);
    await details.focus();
    await expect(details).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dry.getByRole('list', { name: 'Dry run calls' })).toBeVisible();
    await page.keyboard.press('Space');
    await expect(dry.getByRole('list', { name: 'Dry run calls' })).toHaveCount(0);
    proposals = [
      {
        routineId: ROUTINE,
        versionId: 'v1',
        number: 1,
        name: fence.name,
        description: fence.description,
        summary: fence.summary,
        report: fence.report,
        // Stored as the server parses it, entry first.
        flow: parseRoutineFlow(flow),
        state: 'proposed',
        builtBy: { type: 'user', id: 'x' },
        byYou: true,
        createdAt: new Date().toISOString(),
      },
    ];
    await page.getByRole('button', { name: 'Propose', exact: true }).click();
    await expect(page.getByText(/Proposed, waiting for an admin/)).toBeVisible();
    await expect(chart).toBeVisible();
    const activity = await previewSignal;
    expect(activity.status()).toBe(204);
    const { build } = activity.request().postDataJSON();
    expect(build).toMatchObject({
      chatId: new URL(page.url()).pathname.split('/').at(-1),
      draftKey: expect.stringMatching(/^[a-zA-Z0-9_-]+:\d+:\d+$/),
    });
    expect(seen.proposed).toEqual([
      {
        sourceId: SOURCE,
        build,
        name: fence.name,
        description: fence.description,
        summary: fence.summary,
        report: fence.report,
        // The chart goes with the proposal, entry first, so the routine page shows it.
        flow: parseRoutineFlow(flow),
      },
    ]);
    // Reopening the chat shows it as proposed and starts no dry run.
    await page.reload();
    await expect(page.getByText(/Proposed, waiting for an admin/)).toBeVisible();
    await expect(flowToggle).toBeVisible();
    await expect(chart).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Propose', exact: true })).toHaveCount(0);
    expect(seen.previews).toBe(0);
  });

  test('a draft with no dry run can be proposed; one naming a routine proposes a new version', async ({
    page,
    retainer,
  }) => {
    const seen = await stubRoutes(page, () => draft({ preview: null }));
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: draftText({ ...fence, preview: null, routine: ROUTINE }) }],
      stopReason: 'end_turn',
    });
    await ask(page, retainer, retainer.keys.user, 'Change my won-deal routine.');
    await expect(page.getByText(/No stored dry run/)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Routine flow' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Propose new version', exact: true }).click();
    await expect.poll(() => seen.proposed.length).toBe(1);
    expect(seen.proposed[0]).toMatchObject({ sourceId: SOURCE, routineId: ROUTINE });
  });

  test('while its dry run goes, the card polls only the runs and reads the draft once', async ({
    page,
    retainer,
  }) => {
    const seen = await stubRoutes(page, () =>
      draft({ preview: { available: true, done: false, runs: [{ ...run, status: 'running' }] } }),
    );
    let polls = 0;
    await page.route(`**/v1/routines/previews/${PREVIEW}`, async (route) => {
      polls++;
      await route.fulfill({
        json: {
          previewId: PREVIEW,
          done: polls > 1,
          runs: [polls > 1 ? run : { ...run, status: 'running' }],
        },
      });
    });
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: draftText({ ...fence, flow: [{ id: 'unfinished' }] }) }],
      stopReason: 'end_turn',
    });
    await ask(page, retainer, retainer.keys.user, 'Thank won deals.');
    const dry = page.getByRole('region', { name: 'Dry run', exact: true });
    await expect(dry.getByRole('status').getByText('Running', { exact: true })).toBeVisible();
    await expect(dry.getByText('Passed', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(dry.getByText('Done', { exact: true })).not.toBeVisible();
    await expect(page.getByRole('region', { name: 'Routine flow' })).toHaveCount(0);
    expect(polls).toBeGreaterThanOrEqual(2);
    expect(seen.drafts).toBe(1);
    expect(seen.previews).toBe(0);
  });

  test('a dry run poll that fails stops and says so; one gone reads the draft again', async ({
    page,
    retainer,
  }) => {
    let gone = false;
    const seen = await stubRoutes(page, () =>
      draft({
        preview: gone
          ? { available: false }
          : { available: true, done: false, runs: [{ ...run, status: 'running' }] },
      }),
    );
    let polls = 0;
    await page.route(`**/v1/routines/previews/${PREVIEW}`, async (route) => {
      polls++;
      if (polls === 1)
        return route.fulfill({
          status: 500,
          json: { error: { code: 'internal', message: 'boom' } },
        });
      gone = true;
      return route.fulfill({
        status: 404,
        json: { error: { code: 'not_found', message: 'gone' } },
      });
    });
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: draftText(fence) }],
      stopReason: 'end_turn',
    });
    await ask(page, retainer, retainer.keys.user, 'Thank won deals.');
    await expect(page.getByText(/Couldn’t follow this dry run: boom/)).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole('button', { name: 'Propose', exact: true })).toBeVisible();
    await page.waitForTimeout(4500);
    expect(polls).toBe(1);
    // Reopened, the next poll finds the dry run gone and the draft is read again.
    await page.reload();
    await expect(page.getByText(/The attached dry run is unavailable/)).toBeVisible({
      timeout: 10_000,
    });
    expect(seen.drafts).toBeGreaterThanOrEqual(3);
  });

  test('keeps preview warnings and failures visible with the trace closed', async ({
    page,
    retainer,
  }) => {
    const stopped = {
      ...run,
      calls: [{ ...run.calls[0], operation: 'tool', code: 'stop' }],
    };
    const failed = {
      ...run,
      id: 'run-2',
      status: 'failed',
      code: 'routine_error',
      output: { error: 'The sample record needs an owner.' },
    };
    let runs: object[] = [stopped];
    await stubRoutes(page, () => draft({ preview: { available: true, done: true, runs } }));
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: draftText(fence) }],
      stopReason: 'end_turn',
    });
    await ask(page, retainer, retainer.keys.user, 'Thank won deals.');
    const dry = page.getByRole('region', { name: 'Dry run', exact: true });
    await expect(dry.getByText('Warning', { exact: true })).toBeVisible();
    await expect(dry.getByText(/Later steps were not checked/)).toBeVisible();
    await expect(dry.getByRole('list', { name: 'Dry run calls' })).toHaveCount(0);
    runs = [stopped, failed];
    await page.reload();
    await expect(dry.getByRole('status').getByText('Failed', { exact: true })).toBeVisible();
    await expect(dry.getByRole('alert')).toContainText('The sample record needs an owner.');
    await expect(dry.getByText(/Later steps were not checked/)).toBeVisible();
    await expect(dry.getByRole('list', { name: 'Dry run calls' })).toHaveCount(0);
  });

  test('a draft whose check no longer holds offers no Propose', async ({ page, retainer }) => {
    await stubRoutes(page, () => draft({ ok: false }));
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: draftText(fence) }],
      stopReason: 'end_turn',
    });
    await ask(page, retainer, retainer.keys.user, 'Thank won deals.');
    await expect(page.getByText(/This draft needs a fresh check/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Propose', exact: true })).toHaveCount(0);
  });

  test('New routine opens the chat’s starter, which creates a chat only on send', async ({
    page,
    retainer,
  }) => {
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: 'A weekly review could save time.' }],
      stopReason: 'end_turn',
    });
    await signIn(page, retainer.url, retainer.keys.user);
    await openWorkspacePage(page, 'Routines');
    await expect(page.getByRole('textbox', { name: 'Describe the routine' })).toHaveCount(0);
    await page.getByRole('link', { name: 'New routine' }).click();
    await expect(page).toHaveURL(/\/chat\?new=routine$/);
    await expect(page.getByText(/an admin approves it before anything runs/)).toBeVisible();
    await expect(page.getByText('No chats yet')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove Routine skill' })).toBeVisible();
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('Review new deals once a week');
    await message.press('Enter');
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]+$/);
    await expect(page.getByLabel('You')).toContainText('Review new deals once a week');
    await expect(page.getByText('A weekly review could save time.')).toBeVisible();
    const id = new URL(page.url()).pathname.split('/').at(-1);
    await expect
      .poll(
        async () =>
          (await retainer.request(`/agent/chats/${id}`, undefined, retainer.keys.user)).running,
      )
      .toBe(false);
  });
});

test.describe('prepared routines', () => {
  test.use({ agentFixture: true, routineFixture: true, workspaceTemplate: 'sales' });

  test('reviews a prepared enrollment’s start step and keeps sample details optional', async ({
    page,
    retainer,
  }) => {
    const key = retainer.keys.user;
    await retainer.request('/objects/company/records', { values: { name: 'Acme' } }, key);
    const checked = await retainer.request(
      '/routines/validate',
      {
        manifest: {
          when: { kind: 'enrollment', object: 'company' },
          limits: { runs: 8, days: 12 },
          uses: { tools: [], model: false },
        },
        code: `export async function main({ enrollment }: EnrollmentContext<'company'>) {
        await enrollment.note('Ready for follow-up');
      }`,
      },
      key,
    );
    await retainer.passRoutineCheck(checked.jobId);
    const definition = {
      name: 'Company follow-up',
      sourceId: checked.sourceId,
      description: 'Track follow-up with an enrolled company.',
      summary: 'Adds a note when the enrollment starts.',
      report: {
        verdict: 'partial',
        gaps: [
          {
            part: 'Send the follow-up through WhatsApp',
            reason: 'no_tool',
            fix: 'Install a WhatsApp extension.',
          },
        ],
      },
      flow: [
        { id: 'note', kind: 'write', label: 'Add a note', next: [{ to: 'done' }] },
        { id: 'done', kind: 'end', label: 'Finish', next: [] },
      ],
    };
    await signIn(page, retainer.url, key);
    await page.getByRole('link', { name: 'Chat', exact: true }).click();
    answerWith(
      retainer,
      'preview_routine',
      { sourceId: checked.sourceId },
      'I queued the dry run.',
    );
    const stream = page.waitForResponse((response) => response.url().endsWith('/stream'));
    await send(page, 'Preview a company follow-up.');
    const previewOutput = (await (await stream).text())
      .split('\n')
      .find((line) => line.startsWith('data: ') && line.includes('tool-output-available'));
    const { previewId, sourceId } = JSON.parse(previewOutput?.slice(6) ?? '{}').output;
    expect(previewId).toBeTruthy();
    answerWith(
      retainer,
      'prepare_build',
      { feature: 'routine', definition: { ...definition, sourceId, previewId } },
      'I prepared the follow-up.',
    );
    await send(page, 'Draft a company follow-up.');
    const dry = page.getByRole('region', { name: 'Dry run', exact: true }).first();
    await expect(dry.getByRole('status').getByText('Running', { exact: true })).toBeVisible();
    await expect(dry.getByText(/start step only/)).toBeVisible();
    const buildRoute = '**/v1/builds/*';
    await page.route(buildRoute, (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: 'unavailable', message: 'Try again shortly.' } },
      }),
    );
    await expect(dry.getByRole('status').getByText('Update failed')).toBeVisible();
    await expect(dry.getByRole('alert')).toContainText('Try again shortly.');
    await page.unroute(buildRoute);
    await page.reload();
    expect(await retainer.runRoutines()).toEqual({ executed: 1 });
    await expect(dry.getByText('Passed', { exact: true })).toBeVisible();
    await expect(page.getByText(/at most 8 times over 12 days/)).toBeVisible();
    await expect(page.getByText(/Install a WhatsApp extension/)).toBeVisible();
    const propose = page.getByRole('button', { name: 'Propose', exact: true });
    const details = dry.getByText('Show dry-run details', { exact: true });
    const calls = dry.getByRole('list', { name: 'Dry run calls' });
    await expect(propose).toBeInViewport();
    await expect(calls).toHaveCount(0);
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      await details.focus();
      await page.keyboard.press('Enter');
      await expect(calls).toBeVisible();
      await expect(dry.getByText('Acme', { exact: true })).toBeVisible();
      expect(await dry.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
      await page.keyboard.press('Space');
      await expect(details).toBeFocused();
      expect(await details.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
      await expect(calls).toHaveCount(0);
      await page.keyboard.press('Tab');
      await expect(page.getByText('Show routine flow', { exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(page.getByText('Show the code', { exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(propose).toBeFocused();
    }

    answerWith(
      retainer,
      'prepare_build',
      { feature: 'routine', definition: { ...definition, name: 'Follow-up without a preview' } },
      'Prepared without a dry run.',
    );
    await send(page, 'Show another draft without a preview.');
    const empty = page.getByRole('region', { name: 'Dry run', exact: true }).last();
    await expect(empty.getByText('Unavailable', { exact: true })).toBeVisible();
    await expect(
      empty.getByText(/Ask the agent for a preview of the enrollment’s start step/),
    ).toBeVisible();
    await expect(empty.getByText(/an admin can test|Show dry-run details/i)).toHaveCount(0);
  });

  test('proposes a checked routine from chat and runs the approved version only on click', async ({
    page,
    retainer,
  }) => {
    const key = retainer.keys.user;
    const person = await retainer.request(
      '/objects/person/records',
      { values: { name: 'Dana Lee' } },
      key,
    );
    const checked = await retainer.request(
      '/routines/validate',
      {
        manifest: {
          when: { kind: 'manual', object: 'person', label: 'Review' },
          uses: { tools: [], model: false },
        },
        code: 'export async function main({ record }: RoutineContext<"person">) { return record.id; }',
      },
      key,
    );
    await retainer.passRoutineCheck(checked.jobId);
    const notice = 'Prepared the routine draft.';
    answerWith(
      retainer,
      'prepare_build',
      {
        feature: 'routine',
        definition: {
          name: 'Review a contact',
          description: 'Review the selected contact on demand.',
          sourceId: checked.sourceId,
          summary: 'Reads a contact.',
          report: { verdict: 'full', gaps: [] },
        },
      },
      notice,
    );
    await signIn(page, retainer.url, key);
    await page.getByRole('link', { name: 'Chat', exact: true }).click();
    await send(page, 'Make a manual contact review');
    await expect(page.getByText(notice)).toBeVisible();
    await expect(page.getByText(/No dry run attached/)).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Review a contact' })).toBeVisible();
    await page.getByRole('button', { name: 'Propose', exact: true }).click();
    await expect(page.getByRole('link', { name: 'Review and approve' })).toBeVisible();
    const chatPath = new URL(page.url()).pathname;
    const listed = await retainer.request('/routines', undefined, key);
    expect(listed.routines).toMatchObject([{ name: 'Review a contact', activeVersion: null }]);
    const routineId = listed.routines[0].id;
    const detail = await retainer.request(`/routines/${routineId}`, undefined, key);
    const versionId = detail.versions[0].id;
    await retainer.request(`/routines/${routineId}/versions/${versionId}/approve`, {}, key);
    answerWith(
      retainer,
      'prepare_routine_run',
      { routineId, recordIds: [person.id] },
      'Prepared the run for Dana Lee.',
    );
    await page.goto(`${retainer.url}${chatPath}`);
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('/run-routine');
    await message.press('Enter');
    await page
      .getByRole('listbox', { name: 'Routines' })
      .getByRole('option', { name: /Review a contact/ })
      .click();
    await expect(message).toHaveAttribute('placeholder', 'Which records should it run on?');
    await message.pressSequentially('@Dana');
    await page
      .getByRole('listbox', { name: 'Contacts' })
      .getByRole('option', { name: 'Dana Lee' })
      .click();
    await message.press('Enter');
    await expect(page.getByLabel('You').last()).toContainText(`[record ID: ${person.id}]`);
    const run = page.getByRole('button', { name: 'Run routine', exact: true });
    await expect(run).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Remove Run routine · Review a contact skill' }),
    ).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Review a contact · Version 1' })).toBeVisible();
    await expect(
      page.getByRole('list', { name: 'Target records' }).getByRole('link', { name: 'Dana Lee' }),
    ).toHaveAttribute('href', `/app/r/${person.id}`);
    expect((await retainer.request(`/routines/${routineId}`, undefined, key)).runs).toEqual([]);
    const queued = page.waitForResponse((response) =>
      /\/v1\/routine-actions\/[^/]+\/confirm$/.test(response.url()),
    );
    await run.click();
    const response = await queued;
    expect(response.status()).toBe(202);
    expect(response.request().postDataJSON()).toEqual({});
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: 'You are welcome.' }],
      stopReason: 'end_turn',
    });
    await send(page, 'Thanks');
    await expect(page.getByLabel('You').last()).toHaveText('Thanks');
    await expect(page.getByText('You are welcome.')).toBeVisible();
    const runLink = page.getByRole('link', { name: 'Open run', exact: true });
    await expect(runLink).toBeVisible();
    const runHref = await runLink.getAttribute('href');
    if (!runHref) throw new Error('The run link has no destination');
    await page.reload();
    await expect(runLink).toHaveAttribute('href', runHref);
    await expect(run).toHaveCount(0);
    expect((await retainer.request(`/routines/${routineId}`, undefined, key)).runs).toHaveLength(1);
  });
  test('refines and proposes an MCP routine on the shared review page', async ({
    page,
    retainer,
  }) => {
    const key = retainer.keys.agent;
    await retainer.request('/objects/company/records', { values: { name: 'Acme' } });
    const client = new Client({ name: 'browser-test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${retainer.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${key}` } },
      }),
    );
    try {
      const checked = (
        await callTool(client, 'validate_routine', {
          manifest: {
            when: { kind: 'manual', object: 'company', label: 'Review' },
            uses: { tools: [], model: false },
          },
          code: 'export async function main({ record }: RoutineContext<"company">) { return record.id; }',
          wait: 0,
        })
      ).body;
      await retainer.passRoutineCheck(checked.jobId);
      const preview = (await callTool(client, 'preview_routine', { sourceId: checked.sourceId }))
        .body;
      const definition = {
        name: 'Review a company',
        description: 'Review the selected company on demand.',
        sourceId: checked.sourceId,
        summary: 'Reads a company.',
        previewId: preview.previewId,
        report: { verdict: 'full', gaps: [] },
      };
      const first = (await callTool(client, 'prepare_build', { feature: 'routine', definition }))
        .body;
      expect(first.ok).toBe(true);
      expect(
        (await callTool(client, 'get_build_status', { draftId: first.draftId })).body.status,
      ).toBe('pending');
      const revised = (
        await callTool(client, 'prepare_build', {
          feature: 'routine',
          definition: { ...definition, name: 'Review the chosen company' },
          revisesDraftId: first.draftId,
        })
      ).body;
      expect(revised).toMatchObject({ ok: true, summary: { dryRun: 'pending' } });
      let newDryRuns = 0;
      page.on('request', (request) => {
        if (request.method() === 'POST' && request.url().endsWith('/v1/routines/preview'))
          newDryRuns++;
      });
      await page.goto(`${retainer.url}${revised.previewPath}`);
      await submitKey(page, retainer.keys.user);
      await expect(page.getByRole('heading', { name: 'Review the chosen company' })).toBeVisible();
      const dryRun = page.getByRole('region', { name: 'Dry run', exact: true });
      await expect(dryRun.getByRole('status').getByText('Running', { exact: true })).toBeVisible();
      await retainer.finishRoutinePreview(preview.previewId);
      await expect(dryRun.getByText('Passed', { exact: true })).toBeVisible();
      await expect(dryRun.getByText('Done', { exact: true })).not.toBeVisible();
      await page.reload();
      await page.getByRole('button', { name: 'Propose', exact: true }).click();
      await expect(page.getByRole('link', { name: 'Review and approve' })).toBeVisible();
      expect(newDryRuns).toBe(0);
      expect(
        (await callTool(client, 'get_build_status', { draftId: first.draftId })).body,
      ).toMatchObject({ status: 'kept', receipt: { draftId: revised.draftId, action: 'propose' } });
    } finally {
      await client.close();
    }
  });
});
