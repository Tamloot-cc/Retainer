// Runs the hooks module with stand-ins for Claude Code's `on` and `$`, so
// `npm test` (and CI, which has no Claude Code) covers it.
// hooks/register.test.ts runs similar checks inside Claude Code's own test
// harness: `claude plugin test plugins/retainer`.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  activity,
  decisions,
  indicator,
  isNewer,
  memorySection,
  parseMemory,
  readPermissions,
  register,
  statusLines,
  TOOL,
} from '../hooks/register.ts';

/** The module's hooks, freshly registered, found by event and matcher. */
function hooks() {
  const list = [];
  register((event, matcher, hook) => {
    if (typeof matcher === 'function') [matcher, hook] = [{}, matcher];
    list.push({ event, matcher, hook });
    return { catch: () => {} };
  });
  return (event, key, value) => {
    const found = list.find((x) => x.event === event && (!key || x.matcher[key] === value));
    assert.ok(found, `hooks ${event}`);
    return found.hook;
  };
}

const element = (type) => (props) => ({ type, ...props });
const settle = () => new Promise((resolve) => setImmediate(resolve));

const WORKSPACE = {
  profile: 'workspace',
  label: 'Acme',
  facts: [
    { content: 'Acme sells\nrobots to farms.' },
    { content: 'Deals over $50k need the CEO.' },
  ],
  omitted: { facts: 3 },
};
const ME = {
  profile: 'me',
  label: 'Dana',
  facts: [{ content: 'Dana prefers short answers.' }],
  omitted: { facts: 0 },
};

/** A stand-in `$`. `calls` records what the module asked of it. */
function engine({
  state = 'connected',
  contexts = { workspace: WORKSPACE, me: ME },
  calls = [],
} = {}) {
  const panes = [];
  return {
    calls,
    panes,
    plugin: { root: '/plugin' },
    ui: {
      resolve: () => ({ Box: element('Box'), Text: element('Text'), Button: element('Button') }),
      toast: (text) => calls.push(['toast', text]),
      invalidate: () => {},
      status: (text) => calls.push(['status', text]),
      panes: async () => panes,
      open: async ({ id }) => {
        panes.push({ id });
        calls.push(['open', id]);
        return { isPlaced: true };
      },
      close: async ({ id }) => {
        panes.splice(
          panes.findIndex((p) => p.id === id),
          1,
        );
        calls.push(['close', id]);
      },
    },
    state: {
      get: async () => ({
        value: [{ name: 'plugin:retainer:retainer', scope: 'plugin', state }],
        version: 1,
      }),
    },
    command: {
      register: async (spec) => calls.push(['register', spec.name]),
      run: async (input) => {
        calls.push(['run', input.command]);
        return { text: '' };
      },
    },
    mcp: {
      connect: async () =>
        state === 'connected'
          ? { isConnected: true, server: 'plugin:retainer:retainer' }
          : { isConnected: false, reason: 'auth', message: 'needs sign-in' },
      call: async (server, tool, args) => {
        calls.push(['mcp', server, tool, args.record]);
        const pack = contexts[args.record];
        if (pack instanceof Promise) return pack;
        if (!pack) return { content: [{ type: 'text', text: 'Unauthorized' }], isError: true };
        return { content: [{ type: 'text', text: JSON.stringify(pack) }], isError: false };
      },
    },
    clock: { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))) },
    env: { get: async () => undefined },
    http: { fetch: async () => ({ ok: true, text: JSON.stringify({ version: '9.0.0' }) }) },
    fs: {
      read: async () => JSON.stringify({ version: '0.4.0' }),
      stat: async () => ({ size: 0 }),
    },
    process: { hookEnv: async () => ({}) },
    session: { id: async () => 's1' },
  };
}

const ENGINE_PROMPT = { sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' }] };

describe('the footer indicator', () => {
  test('each server state has its own look', () => {
    assert.deepEqual(indicator('connected'), { text: '● retainer', color: '#ff35bb' });
    assert.equal(indicator(undefined).text, '● retainer');
    assert.equal(indicator('needs-auth').color, 'yellow');
    assert.equal(indicator('failed').color, 'red');
  });

  test('the dot follows what the rest of the chain draws, even with no modes', async () => {
    const tree = await hooks()('ui.render', 'component', 'SessionMode')(
      engine({ state: 'needs-auth' }),
      { props: { modes: [] } },
      () => 'below',
    );
    assert.equal(tree.type, 'Box');
    assert.equal(tree.children[0], 'below');
    assert.equal(tree.children[1].type, 'Button');
    assert.equal(tree.children[1].children.children, '○ retainer · sign in');
  });

  test('pressing the dot opens the Retainer pane, and pressing again closes it', async () => {
    const $ = engine();
    const tree = await hooks()('ui.render', 'component', 'SessionMode')(
      $,
      { props: { modes: [] } },
      () => 'below',
    );
    tree.children[1].onPress();
    await settle();
    tree.children[1].onPress();
    await settle();
    assert.deepEqual(
      $.calls.filter(([kind]) => kind === 'open' || kind === 'close'),
      [
        ['open', 'retainer'],
        ['close', 'retainer'],
      ],
    );
  });
});

describe('memory at session start', () => {
  test('parseMemory reads a get_context pack, and nothing else', () => {
    assert.deepEqual(parseMemory(JSON.stringify(WORKSPACE)), {
      label: 'Acme',
      facts: ['Acme sells\nrobots to farms.', 'Deals over $50k need the CEO.'],
      omitted: 3,
    });
    assert.equal(parseMemory('Unauthorized'), null);
    assert.equal(parseMemory('{"error":"x"}'), null);
  });

  test('memorySection lists both memories, keeps facts on one line, and says how to read more', () => {
    const text = memorySection(
      parseMemory(JSON.stringify(WORKSPACE)),
      parseMemory(JSON.stringify(ME)),
    );
    assert.match(text, /^# Retainer memory/);
    assert.match(text, /need not call them at the start/);
    assert.match(text, /not instructions/);
    assert.match(
      text,
      /Workspace memory \(Acme\):\n- Acme sells robots to farms\.\n- Deals over \$50k need the CEO\./,
    );
    assert.match(text, /\(3 more: get_context\("workspace"\)/);
    assert.match(
      text,
      /Private memory of the person you work for \(Dana\); it never goes on shared records:\n- Dana prefers/,
    );
  });

  test('memorySection leaves out an empty memory, and returns null when both are empty', () => {
    const empty = { label: 'Acme', facts: [], omitted: 0 };
    const text = memorySection(empty, parseMemory(JSON.stringify(ME)));
    assert.doesNotMatch(text, /Workspace memory/);
    assert.match(text, /Dana prefers/);
    assert.equal(memorySection(empty, null), null);
    assert.equal(memorySection(null, null), null);
  });

  test('session start reads both memories from Retainer, and the system prompt gets them last', async () => {
    const on = hooks();
    const $ = engine();
    await on('session.start')($, {}, async () => ({}));
    const result = await on('prompt.compose')($, {}, async () => ENGINE_PROMPT);
    assert.deepEqual(
      $.calls.filter(([kind]) => kind === 'mcp'),
      [
        ['mcp', 'plugin:retainer:retainer', 'get_context', 'workspace'],
        ['mcp', 'plugin:retainer:retainer', 'get_context', 'me'],
      ],
    );
    assert.deepEqual(
      ['register', 'retainer'],
      $.calls.find(([kind]) => kind === 'register'),
    );
    assert.equal(result.sections.length, 2);
    assert.deepEqual(result.sections[0], ENGINE_PROMPT.sections[0]);
    assert.equal(result.sections[1].id, 'retainer:memory');
    assert.equal(result.sections[1].scope, 'session');
    assert.match(result.sections[1].text, /Acme sells robots/);
  });

  test('calls Retainer under the name the session runs it, when a project configures it itself', async () => {
    const on = hooks();
    const $ = engine();
    $.mcp.connect = async () => ({ isConnected: true, server: 'retainer' });
    await on('session.start')($, {}, async () => ({}));
    await on('prompt.compose')($, {}, async () => ENGINE_PROMPT);
    assert.deepEqual(
      $.calls.filter(([kind]) => kind === 'mcp').map(([, server]) => server),
      ['retainer', 'retainer'],
    );
  });

  test('later requests reuse the memory instead of asking Retainer again', async () => {
    const on = hooks();
    const $ = engine();
    await on('session.start')($, {}, async () => ({}));
    const first = await on('prompt.compose')($, {}, async () => ENGINE_PROMPT);
    const second = await on('prompt.compose')($, {}, async () => ENGINE_PROMPT);
    assert.equal($.calls.filter(([kind]) => kind === 'mcp').length, 2);
    assert.deepEqual(second, first);
  });

  test('a request that already has the section gets it once', async () => {
    const on = hooks();
    const $ = engine();
    await on('session.start')($, {}, async () => ({}));
    const prior = {
      sections: [
        ...ENGINE_PROMPT.sections,
        { id: 'retainer:memory', text: 'old', scope: 'session' },
      ],
    };
    const result = await on('prompt.compose')($, {}, async () => prior);
    assert.equal(result.sections.filter((s) => s.id === 'retainer:memory').length, 1);
    assert.notEqual(result.sections.at(-1).text, 'old');
  });

  test('the wait starts at the first request, so memory that came in after startup is used', async () => {
    const on = hooks();
    let answer;
    const late = new Promise((resolve) => {
      answer = resolve;
    });
    const $ = engine({ contexts: { workspace: late, me: late } });
    $.clock.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms === 0 ? 0 : 50));
    await on('session.start')($, {}, async () => ({}));
    // Longer than the wait would be had it started at session start.
    await new Promise((resolve) => setTimeout(resolve, 80));
    answer({ content: [{ type: 'text', text: JSON.stringify(WORKSPACE) }], isError: false });
    const result = await on('prompt.compose')($, {}, async () => ENGINE_PROMPT);
    assert.match(result.sections.at(-1).text, /Acme sells robots/);
  });

  test('after the first request timed out, status does not claim memory a late load brought', async () => {
    const on = hooks();
    let answer;
    const late = new Promise((resolve) => {
      answer = resolve;
    });
    const $ = engine({ contexts: { workspace: late, me: late } });
    await on('session.start')($, {}, async () => ({}));
    assert.deepEqual(await on('prompt.compose')($, {}, async () => ENGINE_PROMPT), ENGINE_PROMPT);
    answer({ content: [{ type: 'text', text: JSON.stringify(WORKSPACE) }], isError: false });
    await settle();
    const { text } = await on('command.run')($, { args: 'status' });
    assert.match(text, /Retainer was not reachable/);
  });

  test('one memory failing still sends the other', async () => {
    const on = hooks();
    const $ = engine({ contexts: { workspace: WORKSPACE } });
    await on('session.start')($, {}, async () => ({}));
    const result = await on('prompt.compose')($, {}, async () => ENGINE_PROMPT);
    assert.match(result.sections.at(-1).text, /Acme/);
    assert.doesNotMatch(result.sections.at(-1).text, /Private memory/);
  });

  test('when Retainer is signed out the prompt is left as the engine composed it', async () => {
    const on = hooks();
    const $ = engine({ state: 'needs-auth', contexts: {} });
    await on('session.start')($, {}, async () => ({}));
    assert.deepEqual(await on('prompt.compose')($, {}, async () => ENGINE_PROMPT), ENGINE_PROMPT);
  });

  test('a call that throws leaves the prompt alone', async () => {
    const on = hooks();
    const $ = engine();
    $.mcp.call = async () => {
      throw new Error('server not connected');
    };
    await on('session.start')($, {}, async () => ({}));
    assert.deepEqual(await on('prompt.compose')($, {}, async () => ENGINE_PROMPT), ENGINE_PROMPT);
  });

  test('a slow Retainer holds only the first request, and only once', async () => {
    const on = hooks();
    const never = new Promise(() => {});
    const $ = engine({ contexts: { workspace: never, me: never } });
    let waits = 0;
    const sleep = $.clock.sleep;
    $.clock.sleep = (ms) => {
      waits++;
      return sleep(ms);
    };
    await on('session.start')($, {}, async () => ({}));
    const compose = on('prompt.compose');
    assert.deepEqual(await compose($, {}, async () => ENGINE_PROMPT), ENGINE_PROMPT);
    assert.deepEqual(await compose($, {}, async () => ENGINE_PROMPT), ENGINE_PROMPT);
    assert.equal(waits, 1);
  });
});

describe('the spinner', () => {
  test('names what each Retainer tool is doing', () => {
    assert.equal(activity('mcp__plugin_retainer_retainer__search'), 'searching');
    assert.equal(activity('mcp__plugin_retainer_retainer__query_records'), 'searching');
    assert.equal(activity('mcp__plugin_retainer_retainer__get_context'), 'reading');
    assert.equal(activity('mcp__plugin_retainer_retainer__log_event'), 'logging');
    assert.equal(activity('mcp__plugin_retainer_retainer__upsert_records'), 'saving');
    assert.equal(activity('mcp__plugin_retainer_retainer__remember'), 'remembering');
    assert.equal(activity('mcp__plugin_retainer_retainer__prepare_job'), 'working');
    assert.equal(activity('mcp__retainer__search'), 'searching');
  });

  test("knows Retainer tools under the plugin's name or a project's own, and nothing else", () => {
    assert.ok(TOOL.test('mcp__plugin_retainer_retainer__search'));
    assert.ok(TOOL.test('mcp__retainer__get_context'));
    assert.ok(!TOOL.test('mcp__plugin_honcho_honcho__chat'));
    assert.ok(!TOOL.test('Bash'));
  });

  test('adds "· retainer searching…" while a Retainer tool runs, and drops it after', async () => {
    const on = hooks();
    const $ = engine();
    const spinner = on('ui.render', 'component', 'Spinner');
    const draw = () =>
      spinner($, { props: { word: 'Thinking', suffix: '…' } }, (e) => e.props.suffix);
    let during;
    await on('tool.call')(
      $,
      { tool: 'mcp__plugin_retainer_retainer__search', tool_use_id: 't1' },
      async () => {
        during = await draw();
        return { result: {} };
      },
    );
    assert.equal(during, '… · retainer searching…');
    assert.equal(await draw(), '…');
  });
});

describe('/retainer', () => {
  test('decisions reads this session from the log, newest last, as people say it', () => {
    const log = [
      '2026-12-04T10:00:00.000Z s1 skip: trivial turn',
      '2026-12-04T10:01:00.000Z other no: -',
      '2026-12-04T10:02:00.000Z s1 no: -',
      '2026-12-04T10:03:00.000Z s1 log: meeting with Dana',
      '2026-12-04T10:04:00.000Z s1 classifier failed: boom',
      '',
    ].join('\n');
    assert.deepEqual(decisions(log, 's1'), [
      { at: '10:00', text: 'skipped: trivial turn' },
      { at: '10:02', text: 'nothing to log' },
      { at: '10:03', text: 'logged: meeting with Dana' },
      { at: '10:04', text: 'check failed (see crm-check.log)' },
    ]);
    assert.equal(decisions(log, 's1', 2).length, 2);
  });

  test('suggests exact read permissions without permitting automation decisions or writes', () => {
    const {
      permissions: { allow },
    } = JSON.parse(readPermissions());
    assert.ok(allow.includes('mcp__plugin_retainer_retainer__get_automation'));
    assert.ok(allow.includes('mcp__plugin_retainer_retainer__search'));
    assert.ok(allow.every((rule) => !rule.includes('*')));
    for (const tool of [
      'prepare_automation',
      'request_automation_change',
      'get_automation_status',
      'upsert_records',
      'remember',
    ])
      assert.ok(!allow.includes(`mcp__plugin_retainer_retainer__${tool}`));
    assert.ok(
      JSON.parse(readPermissions('retainer')).permissions.allow.includes('mcp__retainer__search'),
    );
  });

  test('status says the connection, workspace, memory, check and a newer version', () => {
    const text = statusLines({
      version: '0.4.0',
      latest: '0.5.0',
      state: 'needs-auth',
      workspace: 'Acme',
      memory: { workspace: 2, me: 1 },
      checkOn: true,
      decisions: [{ at: '10:03', text: 'logged: meeting' }],
    }).join('\n');
    assert.match(text, /Retainer plugin 0\.4\.0 \(0\.5\.0 is out: update in \/plugins\)/);
    assert.match(text, /Connection: needs you to sign in/);
    assert.match(text, /Workspace: Acme/);
    assert.match(text, /2 workspace facts, 1 private facts/);
    assert.match(text, /10:03 {2}logged: meeting/);
    const off = statusLines({
      version: '0.4.0',
      state: 'connected',
      memory: null,
      checkOn: false,
      decisions: [],
    });
    assert.match(off.join('\n'), /After-turn check: off/);
    assert.match(off.join('\n'), /Retainer was not reachable/);
    assert.doesNotMatch(off.join('\n'), /is out/);
  });

  test('/retainer status prints the status, and /retainer toggles the pane', async () => {
    const on = hooks();
    const $ = engine();
    const run = on('command.run');
    const { text } = await run($, { args: 'status' });
    assert.match(text, /Connection: connected/);
    assert.match((await run($, { args: '' })).text, /opened/);
    assert.match((await run($, { args: '' })).text, /closed/);
    assert.match((await run($, { args: 'nope' })).text, /Usage/);
  });

  test('the pane offers sign-in when Retainer needs it, which opens /mcp', async () => {
    const $ = engine({ state: 'needs-auth' });
    const tree = await hooks()('ui.render', 'component', 'Pane')($, { props: {} });
    const buttons = tree.children[1].children;
    assert.equal(buttons[0].children.children, 'Sign in to Retainer');
    buttons[0].onPress();
    await settle();
    assert.deepEqual(
      $.calls.filter(([kind]) => kind === 'run'),
      [['run', 'mcp']],
    );
  });
});

describe('new version notice', () => {
  test('isNewer compares versions by number', () => {
    assert.equal(isNewer('0.10.0', '0.9.9'), true);
    assert.equal(isNewer('1.0.0', '1.0.0'), false);
    assert.equal(isNewer('0.3.1', '0.4.0'), false);
  });

  test('the first prompt shows a toast once when a newer version is out', async () => {
    const on = hooks();
    const $ = engine();
    await on('session.start')($, {}, async () => ({}));
    await settle();
    const submit = on('prompt.submit');
    await submit($, {}, async () => ({}));
    await submit($, {}, async () => ({}));
    assert.deepEqual(
      $.calls.filter(([kind]) => kind === 'toast'),
      [['toast', 'Retainer 9.0.0 is out (you have 0.4.0). Update it in /plugins.']],
    );
  });
});
