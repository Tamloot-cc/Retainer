import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { ORIGIN } from '../accounts.js';
import { outsideBuilder } from '../agent-builder.js';
import type { agentClients } from '../agent-clients.js';
import { realNow } from './clock.js';

const entry = fileURLToPath(new URL('../../../../cli/dist/index.js', import.meta.url));

const COMMANDS = new Set([
  '--help',
  'guide',
  'schema',
  'query',
  'agents',
  'agent',
  'assignments',
  'assignment',
  'extensions',
  'workspace',
  'context',
  'record',
  'records',
  'whoami',
  'objects',
  'fields',
  'pages',
  'event',
  'extension',
  'calendar',
  'memory',
  'help',
  'describe',
  'types',
  'members',
  'me',
  'search',
  'templates',
  'capabilities',
  'events',
  'connections',
]);

/** Workspace commands only, on this server, and no files but stdin. */
function allowed(args: unknown): args is string[] {
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) return false;
  const reachesOut = args.some(
    (arg, index) =>
      arg.startsWith('--server') ||
      arg.startsWith('--file=') ||
      (arg === '--file' && args[index + 1] !== '-'),
  );
  return !reachesOut && COMMANDS.has(args[0] ?? '');
}

/** Run the real CLI with a disposable login. Forward only to the fixture apps. */
export async function cliBuilder(
  app: Awaited<ReturnType<typeof agentClients>>['app'],
  token: string,
  workspace: string,
  request: string,
) {
  const root = mkdtempSync(join(tmpdir(), 'agent-cli-'));
  const server = serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const target = url.pathname.startsWith('/account') ? app.accounts : app.api;
      return target.request(ORIGIN + url.pathname + url.search, {
        method: req.method,
        headers: req.headers,
        ...(req.method !== 'GET' && { body: await req.text() }),
      });
    },
  });
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing CLI port');
    const origin = `http://127.0.0.1:${address.port}`;
    mkdirSync(join(root, 'retainer'));
    writeFileSync(
      join(root, 'retainer', 'credentials.json'),
      JSON.stringify({
        lastServer: origin,
        servers: {
          [origin]: {
            accessToken: token,
            accessExpiresAt: realNow() + 7200000,
            refreshToken: 'unused',
            workspace,
          },
        },
      }),
      { mode: 0o600 },
    );
    const execute = (args: string[], stdin: string) =>
      new Promise<{ body: string; isError: boolean }>((resolve) => {
        const child = execFile(
          process.execPath,
          [entry, '--json', ...args],
          {
            cwd: root,
            env: { XDG_CONFIG_HOME: root, RETAINER_URL: origin, RETAINER_WORKSPACE: workspace },
            timeout: 60000,
            maxBuffer: 2000000,
          },
          (error, stdout, stderr) =>
            resolve({ body: stdout || stderr || String(error), isError: !!error }),
        );
        child.stdin?.on('error', () => {}).end(stdin);
      });
    const probe = await execute(['agents'], '');
    if (probe.isError) throw new Error(probe.body);
    return await outsideBuilder(
      {
        getInstructions: () =>
          'You have the Retainer CLI only. Start with --help. Use - for input files.',
        listTools: async () => ({
          tools: [
            {
              name: 'retainer',
              description:
                'Run retainer with an array of arguments and optional stdin. JSON output is enabled.',
              inputSchema: {
                type: 'object',
                properties: {
                  args: { type: 'array', items: { type: 'string' } },
                  stdin: { type: 'string' },
                },
                required: ['args'],
              },
            },
          ],
        }),
        call: async (_name, input) => {
          if (!allowed(input.args))
            return {
              body: 'Choose a workspace command from --help. Pass JSON with --file - and stdin.',
              isError: true,
            };
          return execute(input.args, String(input.stdin ?? ''));
        },
      },
      120,
    )(request);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}
