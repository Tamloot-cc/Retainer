import type { CustomerSession } from '@retainer/shared';
import { expect, it, vi } from 'vitest';
import {
  anthropicCustomerModel,
  CustomerFilesRefused,
  type CustomerTextModel,
  runCustomerReply,
} from './customer.js';

const session = (): CustomerSession => ({
  instructions: 'Test instructions',
  sharedLength: 0,
  tools: [
    {
      name: 'callback',
      description: 'Make a callback task',
      effect: 'write',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    },
  ],
  opening: { history: [] },
  limits: {
    deadline: new Date(Date.now() + 10_000).toISOString(),
    silenceSeconds: 60,
    replyLength: 1500,
    steps: 8,
  },
  model: { provider: 'fake', model: 'fake' },
  recording: false,
});
const call = { id: 'call-1', name: 'callback', input: {} };
const usage = { inputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 1 };
const result = { text: '', calls: [call], usage };
const reply = { text: 'I passed your request to the team.', calls: [], usage };

it('runs only the listed actions and shows their results with the reply', async () => {
  const model = vi
    .fn<CustomerTextModel>()
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce(reply);
  const action = vi.fn().mockResolvedValue({ outcome: 'pending_review' });
  const outcome = await runCustomerReply({
    session: session(),
    model,
    action,
    text: 'Please call back',
    messageId: 'message',
  });
  expect(action).toHaveBeenCalledExactlyOnceWith(
    'callback',
    expect.stringMatching(/^[a-f0-9]{64}$/),
    {},
    expect.any(AbortSignal),
  );
  expect(outcome).toMatchObject({
    status: 'reply_ready',
    text: reply.text,
    actions: [{ name: 'callback', result: { outcome: 'pending_review' } }],
  });
});

it('sends what the agent wrote beside an action, and nothing from a failed attempt', async () => {
  const model = vi
    .fn<CustomerTextModel>()
    .mockResolvedValueOnce({ ...result, text: 'Lost words.', calls: [{ ...call, name: 'gone' }] })
    .mockRejectedValueOnce(new Error('lost model'))
    .mockResolvedValueOnce({ ...result, text: 'Call 101 now.' })
    .mockResolvedValueOnce(reply);
  const outcome = await runCustomerReply({
    session: session(),
    model,
    action: vi.fn().mockResolvedValue({ outcome: 'done' }),
    text: 'My face is swollen',
    messageId: 'message',
  });
  expect(outcome).toMatchObject({
    status: 'reply_ready',
    text: `Call 101 now.\n\n${reply.text}`,
  });
});

it('keeps the final text whole when the agent wrote too much before it', async () => {
  const answer = async (before: string, final: string) => {
    const outcome = await runCustomerReply({
      session: session(),
      model: vi
        .fn<CustomerTextModel>()
        .mockResolvedValueOnce({ ...result, text: before })
        .mockResolvedValueOnce({ ...reply, text: final }),
      action: vi.fn().mockResolvedValue({ outcome: 'refused' }),
      text: 'Book me in',
      messageId: 'message',
    });
    return 'text' in outcome ? outcome.text : '';
  };
  const refused = 'That time was taken.';
  const long = await answer(`First. ${'a'.repeat(3000)}`, refused);
  expect(long).toHaveLength(1500);
  expect(long.startsWith('First.')).toBe(true);
  expect(long.endsWith(`\n\n${refused}`)).toBe(true);
  expect(await answer('Early words.', 'b'.repeat(2000))).toBe('b'.repeat(1500));
});

it('retries before an effect, and fences failures after an effect', async () => {
  const action = vi.fn().mockResolvedValue({ outcome: 'done' });
  const model = vi
    .fn<CustomerTextModel>()
    .mockRejectedValueOnce(new Error('lost model'))
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce(reply);
  expect(
    (
      await runCustomerReply({
        session: session(),
        model,
        action,
        text: 'callback',
        messageId: 'a',
      })
    ).status,
  ).toBe('reply_ready');
  expect(model).toHaveBeenCalledTimes(3);
  model.mockReset().mockResolvedValueOnce(result).mockRejectedValueOnce(new Error('lost model'));
  expect(
    (
      await runCustomerReply({
        session: session(),
        model,
        action,
        text: 'callback',
        messageId: 'b',
      })
    ).status,
  ).toBe('uncertain');
  expect(model).toHaveBeenCalledTimes(2);
});

it('expires an old message without calling the model', async () => {
  const model = vi.fn<CustomerTextModel>();
  const input = { session: session(), model, action: vi.fn(), text: 'Hi', messageId: 'a' };
  expect((await runCustomerReply({ ...input, receivedAt: Date.now() - 86400_000 })).status).toBe(
    'expired',
  );
  expect(model).not.toHaveBeenCalled();
});

const quiet = (): CustomerSession => ({
  ...session(),
  tools: [
    ...session().tools,
    {
      name: 'no_answer',
      description: 'Leave it unanswered',
      effect: 'none',
      noAnswer: true,
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    },
  ],
});
const silence = {
  text: '',
  calls: [{ id: 'quiet', name: 'no_answer', input: { reason: 'Only a thank you' } }],
  usage,
};

it('leaves a message unanswered on purpose, and says why', async () => {
  const model = vi
    .fn<CustomerTextModel>()
    .mockResolvedValueOnce({ ...silence, text: 'They only said thanks.' });
  const action = vi.fn();
  const outcome = await runCustomerReply({
    session: quiet(),
    model,
    action,
    text: 'Thanks!',
    messageId: 'a',
  });
  expect(outcome).toEqual({
    status: 'no_answer',
    reason: 'Only a thank you',
    actions: [],
    usage: { inputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 1 },
  });
  expect(action).not.toHaveBeenCalled();
});

it('stays silent only with a reason', async () => {
  for (const reason of [undefined, '  ', 7]) {
    const model = vi
      .fn<CustomerTextModel>()
      .mockResolvedValueOnce({ ...silence, calls: [{ ...silence.calls[0], input: { reason } }] })
      .mockResolvedValueOnce(reply);
    const outcome = await runCustomerReply({
      session: quiet(),
      model,
      action: vi.fn(),
      text: 'Are you open?',
      messageId: 'a',
    });
    expect(outcome).toMatchObject({ status: 'reply_ready', text: reply.text });
    expect(JSON.stringify(model.mock.lastCall?.[1])).toContain('Say why');
  }
});

it('must answer after an action with an effect', async () => {
  for (const turns of [
    [result, silence, reply],
    // Asked for both at once: the action runs, and the silence is refused.
    [{ ...silence, calls: [...silence.calls, call] }, reply],
  ]) {
    const model = vi.fn<CustomerTextModel>();
    for (const turn of turns) model.mockResolvedValueOnce(turn);
    const outcome = await runCustomerReply({
      session: quiet(),
      model,
      action: vi.fn().mockResolvedValue({ outcome: 'done' }),
      text: 'Please call back',
      messageId: 'a',
    });
    expect(outcome).toMatchObject({ status: 'reply_ready', text: reply.text });
    expect(JSON.stringify(model.mock.lastCall?.[1])).toContain('You already did something');
  }
});

it('shows the model each file with its message, and goes on without one it cannot read', async () => {
  const at = new Date().toISOString();
  const photo = { mediaType: 'image/jpeg', data: new Uint8Array([1]) };
  const pdf = { mediaType: 'application/pdf', data: new Uint8Array([2]) };
  const input = {
    session: {
      ...session(),
      opening: {
        history: [
          {
            role: 'customer' as const,
            text: '[photo]',
            at,
            file: { messageId: 'b', type: 'image/jpeg' },
          },
        ],
      },
    },
    action: vi.fn(),
    text: '[PDF] And this?',
    files: new Map([
      ['b', photo],
      ['a', pdf],
    ]),
    // Both came in the same moment, and each keeps its own file.
    receivedAt: Date.parse(at),
    messageId: 'a',
  };
  const withFiles = [
    { role: 'user', text: '[photo]', file: photo },
    { role: 'user', text: '[PDF] And this?', file: pdf },
  ];
  const withoutFiles = withFiles.map(({ role, text }) => ({ role, text }));
  const tried = async (error: Error) => {
    const model = vi
      .fn<CustomerTextModel>()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(reply);
    expect((await runCustomerReply({ ...input, model })).status).toBe('reply_ready');
    return model.mock.calls.map(([, messages]) => messages);
  };
  expect(await tried(new CustomerFilesRefused())).toEqual([withFiles, withoutFiles]);
  // A busy provider says nothing about the file.
  expect(await tried(new Error('Overloaded'))).toEqual([withFiles, withFiles]);
});

it('sends photos and PDFs in the provider’s own format', async () => {
  let body: { messages: unknown[] } | undefined;
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
  let refuse = false;
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    if (refuse) return Response.json({ type: 'error' }, { status: 400 });
    return Response.json({
      type: 'message',
      id: 'msg_1',
      model: 'claude-sonnet-5-6',
      role: 'assistant',
      content: [{ type: 'text', text: 'Hello.' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });
  try {
    const model = anthropicCustomerModel();
    const real = { ...session(), model: { provider: 'anthropic', model: 'claude-sonnet-5-6' } };
    await model(
      real,
      [
        { role: 'user', text: '[photo]', file: { mediaType: 'image/png', data: Buffer.from('a') } },
        { role: 'assistant', text: 'Got it.' },
        {
          role: 'user',
          text: '[PDF] Read this',
          file: { mediaType: 'application/pdf', data: Buffer.from('b') },
        },
      ],
      AbortSignal.timeout(1000),
    );
    expect(body?.messages).toMatchObject([
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } },
          { type: 'text', text: '[photo]' },
        ],
      },
      { role: 'assistant' },
      {
        role: 'user',
        content: [
          {
            type: 'document',
            source: { type: 'base64', media_type: 'application/pdf', data: 'Yg==' },
          },
          { type: 'text', text: '[PDF] Read this' },
        ],
      },
    ]);
    refuse = true;
    const ask = (message: { file?: { mediaType: string; data: Uint8Array } }) =>
      model(real, [{ role: 'user', text: 'Hi', ...message }], AbortSignal.timeout(1000));
    const locked = { file: { mediaType: 'application/pdf', data: new Uint8Array([1]) } };
    await expect(ask(locked)).rejects.toThrow(CustomerFilesRefused);
    await expect(ask({})).rejects.not.toThrow(CustomerFilesRefused);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it('caches the shared instructions apart from what is specific to the customer', async () => {
  const bodies: Record<string, unknown>[] = [];
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({
      type: 'message',
      id: 'msg_1',
      model: 'claude-sonnet-5-6',
      role: 'assistant',
      content: [{ type: 'text', text: 'Hello.' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 7,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 40,
        output_tokens: 3,
      },
    });
  });
  try {
    const ask = (over: Partial<CustomerSession>) =>
      anthropicCustomerModel()(
        { ...session(), model: { provider: 'anthropic', model: 'claude-sonnet-5-6' }, ...over },
        [{ role: 'user', text: 'Hi' }],
        AbortSignal.timeout(1000),
      );
    const instructions = 'Shared rules.\n\nIt is now noon.';
    const answer = await ask({ instructions, sharedLength: 'Shared rules.'.length });
    expect(answer.usage).toEqual({
      inputTokens: 7,
      cacheReadTokens: 900,
      cacheWriteTokens: 40,
      outputTokens: 3,
    });
    expect(bodies[0]).toMatchObject({
      cache_control: { type: 'ephemeral' },
      system: [
        { type: 'text', text: 'Shared rules.', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 'It is now noon.' },
      ],
    });
    // The customer's own part is only cached by the automatic breakpoint at the end.
    expect(JSON.stringify(bodies[0]).match(/"cache_control"/g)).toHaveLength(2);
    // The closing summary runs once, so writing it to the cache would only cost more.
    await ask({ instructions: 'Summarize.', sharedLength: 0, tools: [] });
    expect(JSON.stringify(bodies[1])).not.toContain('cache_control');
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it('searches with Anthropic’s own tool, goes on after a pause, and keeps the results for the next step', async () => {
  const bodies: Record<string, any>[] = [];
  const found = [
    { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'imaging Haifa' } },
    {
      type: 'web_search_tool_result',
      tool_use_id: 'srv_1',
      content: [
        {
          type: 'web_search_result',
          url: 'https://example.com',
          title: 'Example',
          encrypted_content: 'secret',
          page_age: null,
        },
      ],
    },
  ];
  const cited = {
    type: 'text',
    text: 'on Herzl Street',
    citations: [
      {
        type: 'web_search_result_location',
        url: 'https://example.com',
        title: 'Example',
        encrypted_index: 'index',
        cited_text: 'Herzl Street',
      },
    ],
  };
  const answers = [
    { content: found, stop_reason: 'pause_turn', searches: 1 },
    {
      content: [
        { type: 'text', text: 'There is one ' },
        cited,
        { type: 'text', text: ', says example.com.' },
        { type: 'tool_use', id: 'call_1', name: 'callback', input: {} },
      ],
      stop_reason: 'tool_use',
      searches: 0,
    },
    {
      // The answer may cite what an earlier step found.
      content: [
        { type: 'text', text: 'I asked the team to call. It is ' },
        cited,
        { type: 'text', text: '.' },
      ],
      stop_reason: 'end_turn',
    },
  ];
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    const answer = answers[bodies.length - 1];
    return Response.json({
      type: 'message',
      id: `msg_${bodies.length}`,
      model: 'claude-sonnet-5-6',
      role: 'assistant',
      content: answer?.content,
      stop_reason: answer?.stop_reason,
      stop_sequence: null,
      usage: {
        input_tokens: 7,
        output_tokens: 3,
        ...(answer?.searches !== undefined && {
          server_tool_use: { web_search_requests: answer.searches },
        }),
      },
    });
  });
  const action = vi.fn().mockResolvedValue({ outcome: 'done' });
  try {
    const base = session();
    const outcome = await runCustomerReply({
      session: {
        ...base,
        model: { provider: 'anthropic', model: 'claude-sonnet-5-6' },
        tools: [
          ...base.tools,
          {
            name: 'web_search',
            description: 'Find imaging centers.',
            effect: 'read',
            parameters: {
              type: 'object',
              properties: {},
              required: [],
              additionalProperties: false,
            },
            webSearch: true,
          },
        ],
      },
      model: anthropicCustomerModel(),
      action,
      text: 'Where can I get an X-ray?',
      messageId: 'message',
    });
    expect(outcome).toMatchObject({
      status: 'reply_ready',
      // One sentence in pieces stays one sentence.
      text: 'There is one on Herzl Street, says example.com.\n\nI asked the team to call. It is on Herzl Street.',
      usage: { inputTokens: 21, outputTokens: 9, webSearches: 1 },
    });
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // Retainer never runs the search, and its own action still runs.
  expect(action).toHaveBeenCalledTimes(1);
  expect(bodies[0]?.tools).toEqual([
    expect.objectContaining({ name: 'callback' }),
    { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
  ]);
  const search = [
    expect.objectContaining({ type: 'server_tool_use', id: 'srv_1' }),
    expect.objectContaining({
      type: 'web_search_tool_result',
      content: [expect.objectContaining({ encrypted_content: 'secret' })],
    }),
  ];
  expect(bodies[1]?.messages.at(-1)).toMatchObject({ role: 'assistant', content: search });
  const [, turn, results] = bodies[2]?.messages ?? [];
  expect(turn.content.slice(0, 2)).toEqual(search);
  expect(turn.content.at(-1)).toMatchObject({ type: 'tool_use', id: 'call_1' });
  expect(results.content).toEqual([expect.objectContaining({ tool_use_id: 'call_1' })]);
});

/** Anthropic answers each request with the next of these; `null` is an outage. */
async function searching(answers: (Record<string, unknown> | null)[]) {
  const bodies: Record<string, any>[] = [];
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    const answer = answers[bodies.length];
    bodies.push(JSON.parse(String(init.body)));
    if (!answer) return Response.json({ type: 'error', error: {} }, { status: 400 });
    return Response.json({
      type: 'message',
      id: `msg_${bodies.length}`,
      model: 'claude-sonnet-5-6',
      role: 'assistant',
      stop_sequence: null,
      ...answer,
    });
  });
  const base = session();
  const [callback] = base.tools;
  if (!callback) throw new Error('Missing callback');
  try {
    const outcome = await runCustomerReply({
      session: {
        ...base,
        model: { provider: 'anthropic', model: 'claude-sonnet-5-6' },
        tools: [
          callback,
          { ...callback, name: 'web_search', effect: 'read' as const, webSearch: true },
        ],
      },
      model: anthropicCustomerModel(),
      action: vi.fn().mockResolvedValue({ outcome: 'done' }),
      text: 'Where can I get an X-ray?',
      messageId: 'message',
    });
    return { bodies, outcome };
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}
const asks = { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'x' } };
const finds = { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] };
const spent = (searches: number) => ({
  input_tokens: 7,
  output_tokens: 3,
  server_tool_use: { web_search_requests: searches },
});

it('counts a paused search that then failed', async () => {
  const { outcome } = await searching([
    { content: [asks, finds], stop_reason: 'pause_turn', usage: spent(5) },
    null,
    { content: [{ type: 'text', text: 'On Herzl.' }], stop_reason: 'end_turn', usage: spent(1) },
  ]);
  expect(outcome).toMatchObject({
    status: 'reply_ready',
    text: 'On Herzl.',
    usage: { inputTokens: 14, outputTokens: 6, webSearches: 6 },
  });
});

it('keeps a search result that arrives after the action asked for beside it', async () => {
  const action = (id: string) => ({ type: 'tool_use', id, name: 'callback', input: {} });
  const { bodies, outcome } = await searching([
    { content: [asks, action('call_1')], stop_reason: 'tool_use', usage: spent(0) },
    { content: [finds, action('call_2')], stop_reason: 'tool_use', usage: spent(1) },
    { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', usage: spent(0) },
  ]);
  expect(outcome).toMatchObject({ status: 'reply_ready', usage: { webSearches: 1 } });
  expect(bodies[2]?.messages.at(-2).content).toEqual([
    expect.objectContaining({ type: 'web_search_tool_result', tool_use_id: 'srv_1' }),
    expect.objectContaining({ type: 'tool_use', id: 'call_2' }),
  ]);
});
