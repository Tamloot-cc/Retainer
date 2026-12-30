import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExecutionResult } from '@retainer/extension';
import {
  AGENT_CODE_LIMITS,
  AGENT_CODE_PROTOCOL,
  AGENT_FUNCTION_PREFIX,
  type AgentCheckProblem,
  type AgentCheckResult,
  type AgentFunctionInvocation,
  type AgentStepRequest,
  type AgentStepResult,
  agentManifestSchema,
  agentStepRequestSchema,
  agentStepResultSchema,
  cutText,
  JOB_RUNTIME_LIMITS,
} from '@retainer/shared';
import { z } from 'zod';
import { AGENT_SANDBOX_PRELUDE } from './agent-sandbox.js';
import { compileCode } from './sandbox-compiler.js';
import { startSandbox } from './sandbox-process.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const MAX_IPC_BYTES = JOB_RUNTIME_LIMITS.requestBytes + 4096;
/** How often a running call asks whether it may go on (§6.3, Stop). */
const GO_ON_MS = 2_000;
const LOAD_MS = 5_000;

const EXPORTS = {
  source: (module: string) => `import * as code from '${module}';
export const exported: {
  tools?: { readonly [name: string]: AgentTool };
  routines?: { readonly [name: string]: (event: RoutineEvent, ctx: Ctx) => RoutineResult | Promise<RoutineResult> };
  context?: (ctx: Ctx) => string | Promise<string>;
} = code;
`,
  code: 'invalid_exports',
  message: 'export at least one of tools, routines and context, as the types describe them',
};

const messageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('step'), id: z.int().positive(), request: agentStepRequestSchema }),
  z.object({ kind: z.literal('log'), text: z.string() }),
  z.object({ kind: z.literal('done'), result: z.json() }),
  z.object({
    kind: z.literal('error'),
    message: z.string().optional(),
    code: z.unknown().optional(),
  }),
]);

/** What the code itself came to. */
type Outcome = { ok: true; result: z.infer<ReturnType<typeof z.json>> } | Failure;
type Failure = { ok: false; code: string; message: string };
/** The sandbox or the server gave out, so nothing is known of the code. */
class Interrupted extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** A null character or half an emoji in a line of JSON. The database can store neither. */
const UNSTORABLE = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/i;

async function runSandbox(
  dir: string,
  javascript: string,
  start: unknown,
  signal: AbortSignal,
  step: (request: AgentStepRequest) => Promise<AgentStepResult>,
): Promise<Outcome> {
  const child = await startSandbox(dir, javascript, AGENT_SANDBOX_PRELUDE);
  let resolve!: (outcome: Outcome) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Outcome>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  const reply = (message: unknown) => {
    if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const onAbort = () =>
    reject(
      signal.reason instanceof Interrupted ? signal.reason : new Interrupted('execution_timeout'),
    );
  let ended = false;
  let steps = Promise.resolve();
  const take = (message: z.infer<typeof messageSchema>, line: string) => {
    if (ended || message.kind === 'log') return;
    if (UNSTORABLE.test(line)) {
      ended = true;
      return resolve({
        ok: false,
        code: 'invalid_text',
        message:
          'A step’s input or the result has a null character (\\0) or half an emoji, as when text is cut in the middle of one. Take it out. [...text].slice(0, n).join("") cuts between characters.',
      });
    }
    if (message.kind === 'step') {
      const { id, request } = message;
      // One at a time and in the order asked, so every attempt makes them in the same order.
      steps = steps.then(async () => {
        if (signal.aborted) return;
        const bytes = Buffer.byteLength(JSON.stringify(request));
        const answer =
          bytes > AGENT_CODE_LIMITS.stepBytes
            ? {
                status: 'failed' as const,
                code: 'input_too_large',
                message: `the step’s input is ${bytes} bytes and the limit is ${AGENT_CODE_LIMITS.stepBytes}`,
              }
            : await step(request);
        reply(
          answer.status === 'done'
            ? { id, result: answer.result }
            : {
                id,
                error:
                  answer.status === 'pending'
                    ? { code: 'step_unresolved', message: 'the step has no result' }
                    : { code: answer.code, message: answer.message },
              },
        );
      });
      steps.catch(reject);
      return;
    }
    ended = true;
    // Steps the code did not wait for still finish before the call ends.
    steps.then(() => {
      if (message.kind === 'error') {
        const code = z
          .string()
          .regex(/^[a-z][a-z0-9_]{0,79}$/)
          .safeParse(message.code);
        return resolve({
          ok: false,
          code: code.success ? code.data : 'function_failed',
          message: cutText(message.message ?? 'the function failed', 2000),
        });
      }
      const bytes = Buffer.byteLength(JSON.stringify(message.result));
      resolve(
        bytes > AGENT_CODE_LIMITS.resultBytes
          ? {
              ok: false,
              code: 'result_too_large',
              message: `the result is ${bytes} bytes and the limit is ${AGENT_CODE_LIMITS.resultBytes}`,
            }
          : { ok: true, result: message.result },
      );
    }, reject);
  };
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_IPC_BYTES) {
      ended = true;
      return resolve({ ok: false, code: 'result_too_large', message: 'the code sent too much' });
    }
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {}
      const message = messageSchema.safeParse(raw);
      if (message.success) take(message.data, line);
      else {
        // A step called without a name, for one. The code's own mistake.
        ended = true;
        resolve({
          ok: false,
          code: 'invalid_step',
          message: 'a step takes a name of 1 to 200 characters and a JSON input',
        });
      }
    }
  });
  child.stderr.resume();
  child.once('error', () => reject(new Interrupted('sandbox_unavailable')));
  child.once('close', () => {
    // Out of memory, or an endless await: the code's own end.
    if (!ended)
      resolve({ ok: false, code: 'function_failed', message: 'the code ended without a result' });
  });
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    reply({ kind: 'start', context: start });
    return await promise;
  } finally {
    signal.removeEventListener('abort', onAbort);
    child.kill('SIGKILL');
  }
}

/** Compiles an agent's code, loads it once and reads what it exports (§5). */
export async function checkAgentCode(
  code: string,
  types: string,
  signal: AbortSignal,
): Promise<AgentCheckResult> {
  const compiled = await compileCode(types, code, signal, EXPORTS);
  try {
    // An aborted compiler leaves no output, which is no finding about the code.
    signal.throwIfAborted();
    // What has a line comes first: it is where the author looks.
    const found = compiled.problems.toSorted((a, b) => Number(!a.at) - Number(!b.at));
    const problems = found.slice(0, 40).map(({ code, message: raw, at }) => {
      const message = raw.replace(/typeof import\("[^"]*"\)/g, 'your file');
      const [line, column] = at?.split(':').map(Number) ?? [];
      return {
        code,
        message: cutText(message, 1024),
        ...(line && { line }),
        ...(column && { column }),
      };
    });
    if (problems.length || !compiled.js) return { problems };
    const one = (code: string, message: string): AgentCheckResult => ({
      problems: [{ code, message: cutText(message, 2000) } satisfies AgentCheckProblem],
    });
    const bytes = Buffer.byteLength(compiled.js);
    if (bytes > AGENT_CODE_LIMITS.compiledBytes)
      return one('compiled_too_large', 'the compiled code exceeds 640 KiB');
    const load = AbortSignal.timeout(LOAD_MS);
    const loaded = await runSandbox(
      compiled.dir,
      compiled.js,
      { inputs: { now: new Date().toISOString(), seed: 'check' } },
      AbortSignal.any([signal, load]),
      async () => ({ status: 'failed', code: 'not_running', message: 'the code is only loading' }),
    ).catch((error) => {
      if (load.aborted && !signal.aborted)
        return { ok: false, code: 'load_failed', message: 'loading takes over 5 seconds' } as const;
      throw error;
    });
    if (!loaded.ok) return one('load_failed', `the file did not load: ${loaded.message}`);
    const manifest = agentManifestSchema.safeParse(loaded.result);
    if (!manifest.success) return one('invalid_exports', z.prettifyError(manifest.error));
    return {
      problems: [],
      manifest: manifest.data,
      artifact: {
        protocol: AGENT_CODE_PROTOCOL,
        sourceDigest: hash(code),
        compiledDigest: hash(compiled.js),
        javascript: compiled.js,
      },
    };
  } finally {
    await rm(compiled.dir, { recursive: true, force: true });
  }
}

/** Runs one call of an agent's function. Each step is a request to the server, which saves it. */
export async function executeAgentFunction(
  invocation: AgentFunctionInvocation,
  parent: AbortSignal,
  transport: typeof fetch = fetch,
): Promise<ExecutionResult> {
  const { artifact, call, inputs, tools } = invocation;
  if (hash(artifact.javascript) !== artifact.compiledDigest)
    return { status: 'failed', code: 'invalid_agent_artifact' };
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal]);
  const request = async (path: string, body?: unknown): Promise<unknown> => {
    for (let attempt = 0; ; attempt++) {
      let response: Response | undefined;
      let text = '';
      try {
        response = await transport(new URL(AGENT_FUNCTION_PREFIX + path, invocation.apiOrigin), {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            authorization: `Bearer ${invocation.token}`,
            ...(body !== undefined && { 'content-type': 'application/json' }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
          signal,
          redirect: 'error',
        });
        text = await response.text();
      } catch {
        signal.throwIfAborted();
      }
      if (response?.ok) return JSON.parse(text);
      // The server gave this call up: its lease, its dispatch or the call itself is over.
      if (response && response.status < 500 && response.status !== 429)
        throw new Interrupted('function_fenced');
      // Asking again is safe: a step has one identity.
      if (attempt >= 4) throw new Interrupted('agent_runtime_unavailable');
      await delay(250 * 2 ** attempt, undefined, { signal });
    }
  };
  const step = async (input: AgentStepRequest): Promise<AgentStepResult> => {
    for (;;) {
      const answer = agentStepResultSchema.parse(await request('step', input));
      if (answer.status !== 'pending') return answer;
      await delay(250, undefined, { signal });
    }
  };
  const watch = (async () => {
    while (!signal.aborted) {
      await delay(GO_ON_MS, undefined, { signal });
      await request('state');
    }
  })().catch((error) => {
    if (error instanceof Interrupted) stop.abort(error);
  });
  let dir: string | undefined;
  try {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'retainer-agent-')));
    const output = await runSandbox(
      dir,
      artifact.javascript,
      { call, inputs, tools },
      signal,
      step,
    );
    return { status: 'succeeded', output };
  } catch (error) {
    const reason = stop.signal.aborted ? stop.signal.reason : error;
    return {
      status: 'failed',
      code:
        reason instanceof Interrupted
          ? reason.code
          : parent.aborted
            ? 'execution_timeout'
            : 'agent_runtime_unavailable',
    };
  } finally {
    stop.abort();
    await watch;
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
