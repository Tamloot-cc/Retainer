/**
 * The first module of a job or plan child process. Node's
 * permission model already refuses the file system beyond this directory,
 * child processes, workers and native addons; this prelude closes the rest
 * before the plan's code loads:
 *
 * - module loading: after this file, nothing resolves but the plan itself,
 *   so `import('node:net')` fails however it is spelled;
 * - globals that reach out: fetch, WebSocket, EventSource,
 *   `process.getBuiltinModule` and `process.binding` are removed, and
 *   `process` itself is hidden;
 * - `console` goes to the runner as the run's log.
 *
 * The child holds no token: every read and effect is a line to the runner,
 * which makes the call with the run's token.
 */
export const SANDBOX_IPC = String.raw`
import { registerHooks } from 'node:module';

const proc = globalThis.process;
const stdin = proc.stdin;
const stdout = proc.stdout;
const write = stdout.write.bind(stdout);
const send = (message) => write(JSON.stringify(message) + '\n');

let planLoaded = false;
registerHooks({
  resolve(specifier, context, next) {
    if (!planLoaded && specifier === './plan.mjs') return next(specifier, context);
    throw new Error('plan code cannot import modules');
  },
});

for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']) {
  try { delete globalThis[name]; } catch {}
  try { Object.defineProperty(globalThis, name, { value: undefined, configurable: false, writable: false }); } catch {}
}
for (const name of ['getBuiltinModule', 'binding', '_linkedBinding', 'dlopen', 'reallyExit', 'kill', 'chdir', 'setuid', 'setgid']) {
  try { proc[name] = undefined; } catch {}
}

const format = (value) => {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value); }
};
const log = (...data) => send({ kind: 'log', text: data.map(format).join(' ').slice(0, 500) });
globalThis.console = { log, info: log, warn: log, error: log, debug: log };

const pending = new Map();
let seq = 0;
let started;
const start = new Promise((resolve) => { started = resolve; });

let buffer = '';
stdin.setEncoding('utf8');
stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.kind === 'start') { started(message.context); continue; }
    const call = pending.get(message.id);
    if (!call) continue;
    pending.delete(message.id);
    if (message.error) {
      const error = new Error(message.error.message);
      error.code = message.error.code;
      call.reject(error);
    } else call.resolve(message.result);
  }
});

const plain = (value) => (value === undefined ? {} : JSON.parse(JSON.stringify(value)));
const ask = (message) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  send({ ...message, id });
});
const fail = (error) => send({ kind: 'error', message: String(error?.message ?? error), code: error?.code });
proc.on('unhandledRejection', fail);
proc.on('uncaughtException', fail);
try { Object.defineProperty(globalThis, 'process', { value: undefined, configurable: false, writable: false }); } catch {}

const freezeClock = (timestamp) => {
  // Freeze the clock before module evaluation as well as inside main.
  const NativeDate = Date;
  const startTime = NativeDate.parse(timestamp);
  const frozenNow = () => startTime;
  const RunDate = new Proxy(NativeDate, {
    apply: () => new NativeDate(startTime).toString(),
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length ? args : [startTime], newTarget),
    get: (target, key, receiver) => key === 'now' ? frozenNow : Reflect.get(target, key, receiver),
  });
  Object.defineProperty(NativeDate.prototype, 'constructor', { value: RunDate });
  globalThis.Date = RunDate;
  // A formatter that is given no date reads the real clock.
  const formats = Intl.DateTimeFormat.prototype;
  const getFormat = Object.getOwnPropertyDescriptor(formats, 'format').get;
  const formatters = new WeakMap();
  Object.defineProperty(formats, 'format', {
    configurable: true,
    get() {
      const native = getFormat.call(this);
      let format = formatters.get(native);
      if (!format) {
        format = (date) => native(date === undefined ? startTime : date);
        formatters.set(native, format);
      }
      return format;
    },
  });
  const toParts = formats.formatToParts;
  Object.defineProperty(formats, 'formatToParts', {
    configurable: true,
    writable: true,
    value: function formatToParts(date) {
      return toParts.call(this, date === undefined ? startTime : date);
    },
  });
};
const loadMain = async () => {
  const plan = await import('./plan.mjs');
  planLoaded = true;
  if (typeof plan.main !== 'function') throw new Error('the plan does not export main');
  return plan.main;
};
`;
