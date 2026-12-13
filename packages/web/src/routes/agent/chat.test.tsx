import type {
  JobPlanDetail,
  JobPlanVersion,
  PresentedRecord,
  RoutineView,
  SchemaDescription,
  Session,
} from '@retainer/shared';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { router } from '../extensions/test-router.js';
import { ChatPage, ChatsPage } from './chat.js';
import { firstMessages } from './first-message.js';

vi.mock('@tanstack/react-router', async (original) =>
  (await import('../extensions/test-router.js')).mockRouter(original),
);

const STREAM_URL = 'https://agent.test/chats/chat-1/stream';

function show(
  element: ReactNode,
  over: {
    session?: Partial<Session>;
    objects?: unknown[];
    bindings?: SchemaDescription['workspaceBindings']['current'];
  } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider
        value={{
          session: {
            actor: { type: 'user', id: 'dana', name: 'Dana' },
            agentAvailable: true,
            scopes: ['read', 'write'],
            workspace: { id: 'workspace', name: 'Acme', slug: 'acme' },
            person: true,
            ...over.session,
          } as Session,
          schema: {
            objects: over.objects ?? [],
            workspaceBindings: { current: over.bindings ?? null },
          } as unknown as SchemaDescription,
        }}
      >
        {element}
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
}

/** A UI message stream, as the agent runtime sends it (agent spec §6.1). */
function sse(chunks: unknown[]) {
  const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
  });
}

const saved = [
  { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Who is Dana?' }] },
  {
    id: 'a1',
    role: 'assistant',
    parts: [
      { type: 'step-start' },
      { type: 'reasoning', text: 'Look her up first.', state: 'done' },
      {
        type: 'tool-search',
        toolCallId: 't1',
        state: 'output-available',
        input: { query: 'Dana' },
        output: { results: [] },
      },
      { type: 'text', text: 'Dana is the **CTO** of Acme.', state: 'done' },
    ],
  },
];

function chat(over: { running?: boolean; messages?: unknown[] } = {}) {
  return vi.spyOn(api, 'agentChat').mockResolvedValue({
    id: 'chat-1',
    title: 'Who is Dana?',
    running: over.running ?? false,
    messages: (over.messages ?? saved) as never,
  });
}

/** A new chat, and the server's copy of it once a turn has ended. */
function chatAfterTurn(messages: unknown[], title: string | null = 'Who is Dana?') {
  return vi
    .spyOn(api, 'agentChat')
    .mockResolvedValueOnce({ id: 'chat-1', title, running: false, messages: [] })
    .mockResolvedValue({
      id: 'chat-1',
      title: title ?? 'Tell me about Acme',
      running: false,
      messages: messages as never,
    });
}
/** An empty chat index, where sending creates the chat `id`. */
function startChat(id: string) {
  vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
  return vi.spyOn(api, 'createAgentChat').mockResolvedValue({ id, title: null, createdAt: '' });
}
/** The stream refuses every send before a turn starts, as the runtime does (agent spec §6.1). */
function refuseTurns(code = 'turn_running') {
  vi.spyOn(api, 'agentChatToken').mockResolvedValue({
    token: 't',
    expiresAt: '',
    streamUrl: STREAM_URL,
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ code }), { status: 409 })),
  );
}
const asked = (text: string) => ({ id: 'u2', role: 'user', parts: [{ type: 'text', text }] });

/** A turn's ending as the chat read places it: after the turn's messages. */
const ended = (status: string) => ({
  id: 'end',
  role: 'assistant',
  parts: [{ type: 'data-turn-end', data: { status, code: null } }],
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  router.reset();
});

const planId = '238938bc-4d79-4734-b7b8-2c39eea372c4';
const requestId = 'dbe22c35-1d71-452a-8d32-04d91d7ef86c';
const versionId = '28bc4967-cc2c-4e12-a218-9d05383a2d1b';

function savedJobDraft(start: {
  expectedVersionId: string;
  input: object;
  focusRecordId?: string;
}) {
  router.params = { id: 'chat-1' };
  chat({
    messages: [
      {
        id: 'draft',
        role: 'assistant',
        parts: [
          {
            type: 'tool-prepare_job',
            toolCallId: 'job-draft',
            state: 'output-available',
            output: { kind: 'job_start', planId, requestId, start },
          },
        ],
      },
    ],
  });
  return vi.spyOn(api, 'jobStartReceipt').mockResolvedValue(null);
}

function jobPlan(validation: JobPlanVersion['validation']): JobPlanDetail {
  const version = {
    id: versionId,
    planId,
    number: 1,
    name: 'Dana follow-up',
    description: null,
    goal: 'Follow up with Dana',
    completionCriteria: 'Dana confirms',
    inputSchema: {},
    limits: { maxRuns: 4, maxDays: 2, maxSends: 1 },
    grantCeiling: {
      records: [],
      tools: [
        {
          operation: 'gmail_send_email',
          functionId: 'a1f0c3f4-8d0b-4a39-9a43-3d3d6d6b0a11',
          effectClass: 'send' as const,
          inputDigest: 'in',
          outputDigest: 'out',
          registrationId: 'b6a7f6f2-34f6-4c29-9a3e-9e2f1f0c1b22',
          connection: 'member' as const,
          model: false,
        },
      ],
      model: false,
    },
    intentSteps: {},
    permissions: [],
    access: [],
    approvalDigest: 'digest',
    approvedAt: null,
    withdrawnAt: null,
  };
  return {
    id: planId,
    kind: 'one_off',
    status: 'draft',
    activeVersionId: null,
    name: version.name,
    description: null,
    goal: version.goal,
    createdAt: '',
    versions: [
      { ...version, id: 'another-version', validation: { status: 'valid' } },
      { ...version, validation },
    ],
    triggers: [],
  };
}

describe('ChatPage', () => {
  it('shows the pinned plan, input and authority before starting a saved Jobs draft', async () => {
    await import('../jobs/start-card.js');
    const input = { contact: 'Dana Reed', message: 'Confirm the Friday appointment' };
    const start = {
      expectedVersionId: versionId,
      focusRecordId: '19347f6c-e752-425b-9ad9-c7c88d6c27dc',
      input,
    };
    const source = `export async function main(): Promise<JobReport> {
  return { ending: { kind: 'finish', outcome: 'Friday appointment confirmed' }, notes: {}, log: '', changed: false };
}`;
    const permissions = 'Read admitted email and send Gmail messages';
    const receipt = savedJobDraft(start);
    vi.spyOn(api, 'jobPlan')
      .mockResolvedValueOnce(jobPlan({ status: 'pending' }))
      .mockResolvedValue(jobPlan({ status: 'valid' }));
    const prepare = vi.spyOn(api, 'prepareJob').mockResolvedValue({
      planId,
      versionId: start.expectedVersionId,
      approvalProof: 'reviewed-proof',
      name: 'Dana follow-up',
      description: 'Asks Dana to confirm Friday and stops when she does.',
      goal: 'Follow up with Dana',
      completionCriteria: 'Dana confirms',
      source,
      focus: { id: start.focusRecordId, label: 'Dana Reed' },
      member: { id: 'owner', name: 'Ada' },
      accounts: [{ label: 'ada@example.test', provider: 'gmail' }],
      permissions: [permissions],
      access: [`${permissions} from ada@example.test`],
      limits: { maxDays: 2, maxRuns: 4, maxSends: 1 },
      input,
    });
    const begin = vi
      .spyOn(api, 'startJob')
      .mockResolvedValue({ jobId: 'job-1', receiptId: 'receipt' });
    await act(async () => {
      show(<ChatPage />, { session: { jobsAvailable: true } });
    });

    await waitFor(() => expect(receipt).toHaveBeenCalledWith(planId, requestId, expect.anything()));
    expect(await screen.findByText('Checking the job plan…')).toBeTruthy();
    expect(prepare).not.toHaveBeenCalled();
    await waitFor(() => expect(prepare).toHaveBeenCalledWith(planId, start, expect.anything()), {
      timeout: 3000,
    });
    const submit = await screen.findByRole('button', { name: 'Start job' });
    expect(screen.getByText('Works on', { selector: 'dt' }).nextElementSibling?.textContent).toBe(
      'Dana Reed',
    );
    expect(screen.getByText('Ada')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Dana follow-up' })).toBeTruthy();
    expect(screen.getByText('Asks Dana to confirm Friday and stops when she does.')).toBeTruthy();
    expect(screen.getByText('Follow up with Dana', { selector: 'dd' })).toBeTruthy();
    // The Access list names the mailbox, so the account is not listed twice.
    expect(screen.getByText(`${permissions} from ada@example.test`)).toBeTruthy();
    expect(screen.queryByText('Connected accounts')).toBeNull();
    expect(screen.getByText('Up to 1 email, 4 runs, 2 days')).toBeTruthy();
    const user = userEvent.setup();
    const inputSummary = screen.getByText('Starting inputs');
    const codeSummary = screen.getByText('Plan code');
    expect(inputSummary.closest('details')?.open).toBe(true);
    expect(
      within(inputSummary.closest('details') as HTMLElement).getByText('Contact'),
    ).toBeTruthy();
    expect(
      within(inputSummary.closest('details') as HTMLElement).getByText(input.contact),
    ).toBeTruthy();
    expect(
      within(inputSummary.closest('details') as HTMLElement).getByText(input.message),
    ).toBeTruthy();
    expect(inputSummary.closest('details')?.querySelector('pre')).toBeNull();
    expect(codeSummary.closest('details')?.open).toBe(false);
    expect(codeSummary.closest('details')?.querySelector('code')?.textContent).toBe(source);
    await user.click(codeSummary);
    expect(codeSummary.closest('details')?.open).toBe(true);
    await user.click(codeSummary);
    expect(codeSummary.closest('details')?.open).toBe(false);
    const reviewLink = (screen.getByRole('link', { name: 'Review plan' }) as HTMLAnchorElement)
      .href;
    expect(new URL(reviewLink).searchParams.get('version')).toBe(start.expectedVersionId);
    expect(begin).not.toHaveBeenCalled();
    await user.click(submit);
    expect(begin).toHaveBeenCalledWith(
      planId,
      { ...start, approvalProof: 'reviewed-proof' },
      requestId,
    );
    expect((await screen.findByRole('link', { name: 'Open job' })).getAttribute('href')).toBe(
      '/jobs/job-1',
    );
  });

  it('shows compiler diagnostics for the pinned invalid draft without preparing a Start', async () => {
    await import('../jobs/start-card.js');
    savedJobDraft({ expectedVersionId: versionId, input: {} });
    const problem = 'Export a function named main';
    vi.spyOn(api, 'jobPlan')
      .mockResolvedValueOnce(jobPlan({ status: 'pending' }))
      .mockResolvedValue(jobPlan({ status: 'invalid', problems: [problem] }));
    const prepare = vi.spyOn(api, 'prepareJob');
    const start = vi.spyOn(api, 'startJob');

    show(<ChatPage />, { session: { jobsAvailable: true } });

    expect(await screen.findByText('Checking the job plan…')).toBeTruthy();
    expect(await screen.findByText(problem, {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Ask the assistant to revise it.');
    expect(screen.getByRole('link', { name: 'Review plan' }).getAttribute('href')).toContain(
      `version=${versionId}`,
    );
    expect(screen.queryByRole('button', { name: 'Start job' })).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('shows saved messages: the question, the steps folded into one line, and the answer', async () => {
    router.params = { id: 'chat-1' };
    chat();
    show(<ChatPage />);
    expect(await screen.findByText('Who is Dana?', { selector: 'div' })).toBeTruthy();
    expect(screen.getByText('CTO').tagName).toBe('STRONG');
    // A finished run of steps is one line saying what the agent did.
    const summary = screen.getByRole('button', { name: /Checked your workspace\s*2 steps/ });
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Searched for “Dana”')).toBeNull();
    await userEvent.click(summary);
    expect(screen.getByText('Searched for “Dana”')).toBeTruthy();
    // The thinking is its own line inside, folded until opened.
    const thought = screen.getByRole('button', { name: 'Thought' });
    expect(screen.queryByText('Look her up first.')).toBeNull();
    await userEvent.click(thought);
    expect(screen.getByText('Look her up first.')).toBeTruthy();
  });

  it('puts a question back in the message box to edit, focused', async () => {
    router.params = { id: 'chat-1' };
    chat();
    show(<ChatPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit and send again' }));
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
    expect(box.value).toBe('Who is Dana?');
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(box.selectionStart).toBe('Who is Dana?'.length);
  });

  it('sends exactly one text part to the stream URL with a fresh token, and streams the answer', async () => {
    router.params = { id: 'chat-1' };
    chatAfterTurn([
      asked('Tell me about Acme'),
      {
        id: 'a2',
        role: 'assistant',
        parts: [
          {
            type: 'tool-search',
            toolCallId: 't2',
            state: 'output-available',
            input: { query: 'Acme' },
            output: { results: [] },
          },
          { type: 'text', text: 'Acme is a customer.', state: 'done' },
        ],
      },
    ]);
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    const token = vi
      .spyOn(api, 'agentChatToken')
      .mockResolvedValue({ token: 'stream-token', expiresAt: '', streamUrl: STREAM_URL });
    const fetch = vi.fn(async () =>
      sse([
        { type: 'start', messageId: 'a2' },
        { type: 'start-step' },
        {
          type: 'tool-input-available',
          toolCallId: 't2',
          toolName: 'search',
          input: { query: 'Acme' },
        },
        { type: 'tool-output-available', toolCallId: 't2', output: { results: [] } },
        { type: 'text-start', id: 'x' },
        { type: 'text-delta', id: 'x', delta: 'Acme is a customer.' },
        { type: 'text-end', id: 'x' },
        { type: 'finish-step' },
        { type: 'finish' },
      ]),
    );
    vi.stubGlobal('fetch', fetch);
    show(<ChatPage />);
    const box = await screen.findByRole('textbox', { name: 'Message' });
    await userEvent.type(box, 'Tell me about Acme{Enter}');
    expect(await screen.findByText('Acme is a customer.')).toBeTruthy();
    expect(screen.getByText('Searched for “Acme”')).toBeTruthy();
    expect(token).toHaveBeenCalledWith('chat-1');
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(STREAM_URL);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer stream-token');
    expect(init.credentials).toBe('omit');
    expect(JSON.parse(String(init.body))).toEqual({
      message: { parts: [{ type: 'text', text: 'Tell me about Acme' }] },
    });
  });

  it("shows the chat's title once its first message has set it", async () => {
    router.params = { id: 'chat-1' };
    const detail = chatAfterTurn(
      [
        asked('Tell me about Acme'),
        { id: 'a2', role: 'assistant', parts: [{ type: 'text', text: 'Acme is a customer.' }] },
      ],
      null,
    );
    vi.spyOn(api, 'agentChatToken').mockResolvedValue({
      token: 'stream-token',
      expiresAt: '',
      streamUrl: STREAM_URL,
    });
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sse([
          { type: 'start', messageId: 'a2' },
          { type: 'text-start', id: 'x' },
          { type: 'text-delta', id: 'x', delta: 'Acme is a customer.' },
          { type: 'text-end', id: 'x' },
          { type: 'finish' },
        ]),
      ),
    );
    show(<ChatPage />);
    expect(await screen.findByRole('heading', { name: 'New chat' })).toBeTruthy();
    await userEvent.type(
      screen.getByRole('textbox', { name: 'Message' }),
      'Tell me about Acme{Enter}',
    );
    expect(await screen.findByRole('heading', { name: 'Tell me about Acme' })).toBeTruthy();
    // The server's copy replaced what was streamed, answer included.
    expect(await screen.findByText('Acme is a customer.')).toBeTruthy();
    expect(detail).toHaveBeenCalledTimes(2);
  });

  it('says in plain words how a turn ended, and offers a new chat when this one is over', async () => {
    router.params = { id: 'chat-1' };
    chatAfterTurn([asked('Hi'), ended('context_limit_reached')]);
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    vi.spyOn(api, 'agentChatToken').mockResolvedValue({
      token: 't',
      expiresAt: '',
      streamUrl: STREAM_URL,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sse([
          { type: 'start', messageId: 'a2' },
          { type: 'data-turn-end', data: { status: 'context_limit_reached', code: null } },
          { type: 'finish' },
        ]),
      ),
    );
    show(<ChatPage />);
    await userEvent.type(await screen.findByRole('textbox', { name: 'Message' }), 'Hi{Enter}');
    expect(await screen.findByText(/too long to continue/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Start a new chat' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
  });

  it("doesn't let a copy fetched mid-turn replace the stream, and takes the server's after", async () => {
    router.params = { id: 'chat-1' };
    const detail = vi
      .spyOn(api, 'agentChat')
      .mockResolvedValueOnce({ id: 'chat-1', title: 'Hi', running: false, messages: [] })
      // Mid-turn: only the person's message is saved yet.
      .mockResolvedValueOnce({
        id: 'chat-1',
        title: 'Hi',
        running: true,
        messages: [asked('Hi')] as never,
      })
      .mockResolvedValue({
        id: 'chat-1',
        title: 'Hi',
        running: false,
        messages: [
          asked('Hi'),
          { id: 'a2', role: 'assistant', parts: [{ type: 'text', text: 'Hello there.' }] },
          ended('refused'),
        ] as never,
      });
    vi.spyOn(api, 'agentChatToken').mockResolvedValue({
      token: 't',
      expiresAt: '',
      streamUrl: STREAM_URL,
    });
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    const encoder = new TextEncoder();
    let finish = () => {};
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                const write = (chunk: unknown) =>
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
                write({ type: 'start', messageId: 'a2' });
                write({ type: 'text-start', id: 'x' });
                write({ type: 'text-delta', id: 'x', delta: 'Hello there.' });
                finish = () => {
                  write({ type: 'text-end', id: 'x' });
                  write({ type: 'data-turn-end', data: { status: 'refused', code: null } });
                  write({ type: 'finish' });
                  controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                  controller.close();
                };
              },
            }),
            {
              headers: {
                'content-type': 'text/event-stream',
                'x-vercel-ai-ui-message-stream': 'v1',
              },
            },
          ),
      ),
    );
    show(<ChatPage />);
    await userEvent.type(await screen.findByRole('textbox', { name: 'Message' }), 'Hi{Enter}');
    expect(await screen.findByText('Hello there.')).toBeTruthy();
    // The person leaves the tab and comes back: the chat is fetched mid-turn.
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Hello there.')).toBeTruthy();
    finish();
    // The turn ended: the server's copy, with its ending, is what shows.
    expect(await screen.findByText('The agent declined to answer this.')).toBeTruthy();
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(3));
    expect(screen.getByText('Hello there.')).toBeTruthy();
    expect(screen.getByText('The agent declined to answer this.')).toBeTruthy();
    expect(document.querySelector('.retainer-mark[data-mood="error"]')).toBeTruthy();
  });

  it('shows how a turn ended after a reload, from the saved chat', async () => {
    router.params = { id: 'chat-1' };
    chat({ messages: [...saved, ended('context_limit_reached')] });
    show(<ChatPage />);
    expect(await screen.findByText(/too long to continue/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Start a new chat' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
  });

  it('after Stop, shows the saved chat, and checks back until the runtime has stopped', async () => {
    router.params = { id: 'chat-1' };
    let runtimeStopped = false;
    let opened = false;
    const detail = vi.spyOn(api, 'agentChat').mockImplementation(async () => {
      if (!opened) {
        opened = true;
        return { id: 'chat-1', title: 'Who is Dana?', running: false, messages: [] };
      }
      // Cancelled; until the runtime stops, the step it was on isn't saved yet.
      if (!runtimeStopped)
        return {
          id: 'chat-1',
          title: 'Who is Dana?',
          running: false,
          stopping: true,
          messages: [...saved.slice(0, 1), ended('cancelled')] as never,
        };
      return {
        id: 'chat-1',
        title: 'Who is Dana?',
        running: false,
        stopping: false,
        messages: [
          ...saved.slice(0, 1),
          {
            id: 'a2',
            role: 'assistant',
            parts: [
              { type: 'text', text: 'Dana is a buyer at Acme.' },
              { type: 'data-turn-end', data: { status: 'cancelled', code: null } },
            ],
          },
        ] as never,
      };
    });
    vi.spyOn(api, 'agentChatToken').mockResolvedValue({
      token: 't',
      expiresAt: '',
      streamUrl: STREAM_URL,
    });
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    vi.spyOn(api, 'cancelAgentChat').mockResolvedValue({ cancelled: true });
    // A stream that never ends: only Stop ends the turn on this page.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_url: string, init?: RequestInit) =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify({ type: 'start', messageId: 'a2' })}\n\n`,
                  ),
                );
                init?.signal?.addEventListener('abort', () =>
                  controller.error(new DOMException('aborted', 'AbortError')),
                );
              },
            }),
            {
              headers: {
                'content-type': 'text/event-stream',
                'x-vercel-ai-ui-message-stream': 'v1',
              },
            },
          ),
      ),
    );
    show(<ChatPage />);
    await userEvent.type(
      await screen.findByRole('textbox', { name: 'Message' }),
      'Who is Dana?{Enter}',
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    expect(await screen.findByText('Stopping…')).toBeTruthy();
    await waitFor(() => expect(detail.mock.calls.length).toBeGreaterThan(1));
    expect(screen.queryByText('Stopped.')).toBeNull();
    expect(document.querySelector('.retainer-mark[data-mood="stopping"]')).toBeTruthy();
    expect(screen.getByText('Who is Dana?', { selector: 'div' })).toBeTruthy();
    // The runtime saves its step and stops; only checking back can show it.
    const calls = detail.mock.calls.length;
    runtimeStopped = true;
    expect(await screen.findByText('Dana is a buyer at Acme.', {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText('Stopped.')).toBeTruthy();
    expect(screen.queryByText('Stopping…')).toBeNull();
    expect(document.querySelector('.retainer-mark[data-mood="idle"]')).toBeTruthy();
    expect(detail.mock.calls.length).toBeGreaterThan(calls);
  }, 10_000);

  it('explains a refused message: another turn is still running', async () => {
    router.params = { id: 'chat-1' };
    const detail = chat({ messages: [] });
    refuseTurns();
    show(<ChatPage />);
    await userEvent.type(await screen.findByRole('textbox', { name: 'Message' }), 'Hi{Enter}');
    expect(await screen.findByText(/still answering your last message/)).toBeTruthy();
    // No turn ran, so the saved copy doesn't have the message: it stays on screen.
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Hi', { selector: 'div' })).toBeTruthy();
  });

  it('shows a refused message once while the saved copy is still on its way', async () => {
    router.params = { id: 'chat-1' };
    let landed: (value: Awaited<ReturnType<typeof api.agentChat>>) => void = () => {};
    const savedCopy = { id: 'chat-1', title: null, running: false, messages: [] };
    vi.spyOn(api, 'agentChat')
      .mockResolvedValueOnce(savedCopy)
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            landed = resolve;
          }),
      );
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    refuseTurns();
    show(<ChatPage />);
    await userEvent.type(await screen.findByRole('textbox', { name: 'Message' }), 'Hi{Enter}');
    expect(await screen.findByText(/still answering your last message/)).toBeTruthy();
    expect(screen.getAllByText('Hi', { selector: 'div' })).toHaveLength(1);
    landed(savedCopy);
    await waitFor(() => expect(api.agentChat).toHaveBeenCalledTimes(2));
    expect(screen.getAllByText('Hi', { selector: 'div' })).toHaveLength(1);
  });

  it('keeps the chat and a refused message when the refetch after it fails', async () => {
    router.params = { id: 'chat-1' };
    const detail = vi
      .spyOn(api, 'agentChat')
      .mockResolvedValueOnce({
        id: 'chat-1',
        title: 'Who is Dana?',
        running: false,
        messages: saved as never,
      })
      .mockRejectedValue(new Error('Bad gateway'));
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    vi.spyOn(api, 'agentChatToken').mockRejectedValue(new TypeError('Failed to fetch'));
    show(<ChatPage />);
    await userEvent.type(await screen.findByRole('textbox', { name: 'Message' }), 'Hi{Enter}');
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    // The failed refetch doesn't swap the chat for an error: what was shown stays.
    await waitFor(() => expect(screen.getByText('Hi', { selector: 'div' })).toBeTruthy());
    expect(screen.getByText(/CTO/)).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeTruthy();
  });

  it('shows the saved answer when a started turn loses its stream before the first word', async () => {
    router.params = { id: 'chat-1' };
    chatAfterTurn([
      asked('Hi'),
      {
        id: 'a2',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Hello from the saved copy.' }],
      },
    ]);
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    vi.spyOn(api, 'agentChatToken').mockResolvedValue({
      token: 't',
      expiresAt: '',
      streamUrl: STREAM_URL,
    });
    // The runtime claimed the turn and saved the message, then the connection dropped.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify({ type: 'data-received', data: { messageId: 'u2' }, transient: true })}\n\n`,
                  ),
                );
                setTimeout(() => controller.error(new TypeError('network error')), 50);
              },
            }),
            {
              headers: {
                'content-type': 'text/event-stream',
                'x-vercel-ai-ui-message-stream': 'v1',
              },
            },
          ),
      ),
    );
    show(<ChatPage />);
    await userEvent.type(await screen.findByRole('textbox', { name: 'Message' }), 'Hi{Enter}');
    expect(await screen.findByText('Hello from the saved copy.')).toBeTruthy();
    // Not shown twice: the turn ran, so the saved copy has the message.
    expect(screen.getAllByText('Hi', { selector: 'div' })).toHaveLength(1);
  });

  it('keeps a message refused while the last turn stops, and still shows the step saved after Stop', async () => {
    router.params = { id: 'chat-1' };
    let runtimeStopped = false;
    vi.spyOn(api, 'agentChat').mockImplementation(async () => ({
      id: 'chat-1',
      title: 'Who is Dana?',
      running: false,
      stopping: !runtimeStopped,
      messages: [
        ...saved.slice(0, 1),
        runtimeStopped
          ? {
              id: 'a2',
              role: 'assistant',
              parts: [
                { type: 'text', text: 'Dana is a buyer at Acme.' },
                { type: 'data-turn-end', data: { status: 'cancelled', code: null } },
              ],
            }
          : ended('cancelled'),
      ] as never,
    }));
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    refuseTurns('turn_stopping');
    show(<ChatPage />);
    expect(await screen.findByText('Stopping…')).toBeTruthy();
    await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'Hi{Enter}');
    expect(await screen.findByText(/still stopping/)).toBeTruthy();
    expect(screen.getByText('Stopping…')).toBeTruthy();
    expect(screen.queryByText('Stopped.')).toBeNull();
    runtimeStopped = true;
    expect(await screen.findByText('Dana is a buyer at Acme.', {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText('Hi', { selector: 'div' })).toBeTruthy();
    expect(screen.getByText('Stopped.')).toBeTruthy();
  }, 10_000);

  it('shows a turn still running from before, and stops it', async () => {
    router.params = { id: 'chat-1' };
    chat({ running: true, messages: saved.slice(0, 1) });
    const cancel = vi.spyOn(api, 'cancelAgentChat').mockResolvedValue({ cancelled: true });
    show(<ChatPage />);
    expect(await screen.findByText('Still working on your last message…')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(cancel).toHaveBeenCalledWith('chat-1');
  });

  it('deletes the chat after asking, then goes back to the list', async () => {
    router.params = { id: 'chat-1' };
    chat();
    const remove = vi.spyOn(api, 'deleteAgentChat').mockResolvedValue(undefined);
    show(<ChatPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete chat' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete this chat?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete chat' }));
    await waitFor(() => expect(router.navigate).toHaveBeenCalledWith({ to: '/chat' }));
    expect(remove).toHaveBeenCalledWith('chat-1');
  });
});

describe('ChatsPage', () => {
  it("lists the person's chats, newest first, and marks one still answering", async () => {
    vi.spyOn(api, 'agentChats').mockResolvedValue({
      chats: [
        { id: 'old', title: 'Older chat', createdAt: '2026-11-01T00:00:00Z', status: 'idle' },
        {
          id: 'new',
          title: null,
          createdAt: '2026-11-20T00:00:00Z',
          lastActiveAt: '2026-11-25T00:00:00Z',
          status: 'running',
        },
      ],
    });
    show(<ChatsPage />);
    const list = await screen.findByRole('region', { name: 'Your chats' });
    const links = within(list).getAllByRole('link');
    expect(links.map((l) => l.textContent)).toEqual([
      expect.stringContaining('Untitled chat'),
      expect.stringContaining('Older chat'),
    ]);
    expect(within(links[0] as HTMLElement).getByText('Answering…')).toBeTruthy();
  });

  it('starts a chat from the first message and opens it', async () => {
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    const create = vi
      .spyOn(api, 'createAgentChat')
      .mockResolvedValue({ id: 'chat-9', title: null, createdAt: '2026-11-26T00:00:00Z' });
    show(<ChatsPage />);
    expect(await screen.findByText('No chats yet')).toBeTruthy();
    await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'Hello{Enter}');
    await waitFor(() =>
      expect(router.navigate).toHaveBeenCalledWith({ to: '/chat/$id', params: { id: 'chat-9' } }),
    );
    expect(create).toHaveBeenCalled();
  });
});

describe('ChatsPage starters (chat-builds.md §5.2)', () => {
  const companies = { nameSingular: 'company', namePlural: 'companies', labelPlural: 'Companies' };
  it('routes a saved routine drafting link into Jobs when available', async () => {
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    router.search = { new: 'routine' };
    show(<ChatsPage />, { session: { jobsAvailable: true, routinesAvailable: true } });
    expect(await screen.findByRole('button', { name: 'Remove Job skill' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove Routine skill' })).toBeNull();
  });

  it.each([
    ['dashboard', {}, /Pin it to keep it/, 'Dashboard'],
    ['view', { object: 'company' }, /Save it to keep it/, 'View · Companies'],
    ['routine', {}, /an admin approves it before anything runs/, 'Routine'],
    ['voice_agent', {}, /Try the draft in a test call/, 'Voice agent'],
  ] as const)('opens with the %s skill, creating no chat', async (kind, extra, about, badge) => {
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    const create = vi.spyOn(api, 'createAgentChat');
    router.search = { new: kind, ...extra };
    show(<ChatsPage />, { session: { routinesAvailable: true }, objects: [companies] });
    if (kind === 'voice_agent') {
      expect(await screen.findByRole('heading', { name: 'New voice agent' })).toBeTruthy();
      expect(screen.queryByText('No chats yet')).toBeNull();
      expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull();
    } else expect(await screen.findByText('No chats yet')).toBeTruthy();
    expect(screen.getByText(about)).toBeTruthy();
    expect(screen.getByRole('button', { name: `Remove ${badge} skill` })).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Suggestions' })).toBeNull();
    expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).value).toBe(
      '',
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps the draft and removes job guidance when the user clears the preset', async () => {
    const chats = vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    router.search = { new: 'job' };
    show(<ChatsPage />, { session: { jobsAvailable: true } });
    expect(await screen.findByRole('heading', { name: 'New job' })).toBeTruthy();
    expect(chats).not.toHaveBeenCalled();
    const input = screen.getByRole('textbox', { name: 'Message' });
    await userEvent.type(input, 'Remind me');
    await userEvent.click(screen.getByRole('button', { name: 'Remove Job skill' }));
    expect(await screen.findByText('No chats yet')).toBeTruthy();
    expect(screen.queryByText(/What should the job do/)).toBeNull();
    expect(input).toHaveProperty('value', 'Remind me');
  });

  it('sends the typed request with its skill and record type in the first message', async () => {
    const create = startChat('chat-7');
    router.search = { new: 'view', object: 'company' };
    show(<ChatsPage />, { objects: [companies] });
    const box = await screen.findByRole('textbox', { name: 'Message' });
    expect(box.getAttribute('placeholder')).toBe('Describe a view of Companies…');
    await userEvent.type(box, 'Group them by industry{Enter}');
    await waitFor(() =>
      expect(router.navigate).toHaveBeenCalledWith({ to: '/chat/$id', params: { id: 'chat-7' } }),
    );
    expect(create).toHaveBeenCalledWith(undefined, 'web');
    expect(firstMessages.get('chat-7')).toBe(
      'Group them by industry\n\nHelp me build a saved view using the views guide. Use the "company" record type.',
    );
    firstMessages.delete('chat-7');
  });

  it.each([
    ['routines off', { new: 'routine' }, {}],
    ['no write', { new: 'dashboard' }, { scopes: ['read'] }],
    ['an unknown object', { new: 'view', object: 'deal' }, {}],
  ] as const)('shows the plain index for %s', async (_, search, session) => {
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    router.search = search;
    show(<ChatsPage />, { session: session as Partial<Session>, objects: [companies] });
    expect(await screen.findByText('No chats yet')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'What should I follow up on?' })).toBeTruthy();
  });
});

describe('Composer skills', () => {
  it('filters skills and selects one with the keyboard without sending', async () => {
    const create = startChat('chat-skill');
    show(<ChatsPage />, { session: { routinesAvailable: true } });
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    const user = userEvent.setup();
    await user.type(box, '/');
    const list = screen.getByRole('listbox', { name: 'Skills' });
    expect(within(list).getAllByRole('option')).toHaveLength(6);
    await user.keyboard('da');
    expect(
      within(list)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual([expect.stringContaining('/dashboard')]);
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Remove Dashboard skill' })).toBeTruthy();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe('');
    expect(create).not.toHaveBeenCalled();

    await user.keyboard('Show new deals by month{Enter}');
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(firstMessages.get('chat-skill')).toBe(
      'Show new deals by month\n\nHelp me build a dashboard using the dashboards guide.',
    );
    firstMessages.delete('chat-skill');
  });

  it('can dismiss the picker and remove a skill without losing the draft', async () => {
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    show(<ChatsPage />);
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    const user = userEvent.setup();
    await user.type(box, '/');
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(3);
    await user.keyboard('{ArrowDown}');
    expect(options[1]?.getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(box.value).toBe('/');
    await user.keyboard('v');
    await user.click(screen.getByRole('option', { name: /\/view/ }));
    await user.keyboard('Group active records');
    await user.click(screen.getByRole('button', { name: 'Remove View skill' }));
    expect(box.value).toBe('Group active records');
    expect(document.activeElement).toBe(box);
  });

  it('keeps the request and its skill when creating a chat fails', async () => {
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    vi.spyOn(api, 'createAgentChat').mockRejectedValue(new Error('Could not create chat'));
    show(<ChatsPage />);
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    const user = userEvent.setup();
    await user.click(box);
    await user.paste('/views Group by industry');
    expect(screen.getByRole('button', { name: 'Remove View skill' })).toBeTruthy();
    await user.keyboard('{Enter}');
    await screen.findByRole('alert');
    expect(box.value).toBe('Group by industry');
    expect(screen.getByRole('button', { name: 'Remove View skill' })).toBeTruthy();
  });
});

describe('Composer contacts and manual routines', () => {
  const bindings = {
    contact: {
      object: { id: 'patients-type', name: 'patient' },
      label: { id: 'name-field', name: 'name' },
      emails: { id: 'mail-field', name: 'personalEmail' },
      phones: { id: 'phone-field', name: 'phoneNumbers' },
    },
    conversation: {
      object: { id: 'event-type', name: 'consultation' },
      notes: { id: 'notes-field', name: 'notes' },
    },
  };

  const contact = (id: string, email: string): PresentedRecord => {
    const actor = { type: 'user', id: 'dana', name: 'Dana' } as const;
    return {
      id,
      object: 'patient',
      label: 'Dana Lee',
      fields: { personalEmail: { primary: email } },
      createdAt: '2026-12-07T12:00:00Z',
      updatedAt: '2026-12-07T12:00:00Z',
      createdBy: actor,
      updatedBy: actor,
    };
  };

  it('uses the bound contact object, distinguishes matching names, and sends the selected ID', async () => {
    const create = startChat('chat-contacts');
    const query = vi.spyOn(api, 'queryRecords').mockResolvedValue({
      records: [contact('patient-1', 'dana@one.test'), contact('patient-2', 'dana@two.test')],
      nextCursor: null,
    });
    show(<ChatsPage />, { bindings });
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    const user = userEvent.setup();
    await user.type(box, 'What did we promise @Dana Lee');
    await user.click(await screen.findByRole('option', { name: 'Dana Lee dana@two.test' }));
    expect(query).toHaveBeenLastCalledWith(
      'patient',
      expect.objectContaining({ search: 'Dana Lee' }),
      expect.any(AbortSignal),
    );
    expect(box.value).toBe('What did we promise @Dana Lee ');
    expect(document.activeElement).toBe(box);
    expect(screen.queryByRole('listbox', { name: 'Contacts' })).toBeNull();
    await user.keyboard('last week?{Home}/view ');
    expect(screen.getByRole('button', { name: 'Remove View skill' })).toBeTruthy();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(firstMessages.get('chat-contacts')).toBe(
      'What did we promise @Dana Lee [record ID: patient-2] last week?\n\nHelp me build a saved view using the views guide.',
    );
    firstMessages.delete('chat-contacts');
  });

  it('leaves email addresses alone', async () => {
    vi.spyOn(api, 'agentChats').mockResolvedValue({ chats: [] });
    const query = vi.spyOn(api, 'queryRecords');
    show(<ChatsPage />, { bindings });
    const box = await screen.findByRole('textbox', { name: 'Message' });
    await userEvent.type(box, 'Is dana@two.test correct?');
    expect(screen.queryByRole('listbox', { name: 'Contacts' })).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it('sends a sentence containing unselected @ text without waiting on contact search', async () => {
    const create = startChat('chat-at-text');
    vi.spyOn(api, 'queryRecords').mockImplementation(() => new Promise(() => {}));
    show(<ChatsPage />, { bindings });
    const box = await screen.findByRole('textbox', { name: 'Message' });
    const user = userEvent.setup();
    await user.type(box, 'Remind @sales to send the new pricing deck{Enter}');
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(firstMessages.get('chat-at-text')).toBe('Remind @sales to send the new pricing deck');
    firstMessages.delete('chat-at-text');
  });

  it('asks for an approved manual routine before composing its request', async () => {
    const create = startChat('chat-manual');
    const routine = (id: string, name: string, status: string, kind: string) =>
      ({
        id,
        name,
        status,
        description: '',
        activeVersion: { manifest: { when: { kind } } },
      }) as RoutineView;
    const list = vi.spyOn(api, 'routines').mockResolvedValue({
      timeZone: 'UTC',
      routines: [
        routine('manual-1', 'Update score', 'active', 'manual'),
        routine('manual-2', 'Review patient', 'active', 'manual'),
        routine('manual-3', 'Review outreach', 'paused', 'manual'),
        routine('schedule', 'Review daily', 'active', 'schedule'),
      ],
    });
    show(<ChatsPage />, { bindings, session: { routinesAvailable: true } });
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    const user = userEvent.setup();
    expect(list).not.toHaveBeenCalled();
    await user.type(box, 'Use only Dana{Home}/run-routine ');
    const picker = await screen.findByRole('listbox', { name: 'Routines' });
    expect(await within(picker).findAllByRole('option')).toHaveLength(2);
    await user.keyboard('review');
    expect(
      within(picker)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Review patient']);
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('button', { name: 'Remove Run routine · Review patient skill' }),
    ).toBeTruthy();
    expect(box.value).toBe('Use only Dana');
    expect(create).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(firstMessages.get('chat-manual')).toBe(
      'Use only Dana\n\nPrepare a manual routine run for me to review. Use "Review patient" (routine ID: manual-2).',
    );
    firstMessages.delete('chat-manual');
  });
});
