import { SANDBOX_IPC } from './sandbox-ipc.js';

/**
 * The child that loads an agent's code (agents-rebuild-step-2 §6). It either
 * reads what the file exports or makes one call. Everything that differs from
 * one attempt to the next is fixed before the code loads: the clock, random
 * numbers and `crypto` come from the call.
 */
export const AGENT_SANDBOX_PRELUDE =
  SANDBOX_IPC +
  `
const fixRandom = (seed) => {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  const mix = () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^= h >>> 16) >>> 0;
  };
  let [a, b, c, d] = [mix(), mix(), mix(), mix()];
  const next = () => {
    const t = (a + b + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = ((c << 21) | (c >>> 11)) + t | 0;
    return t >>> 0;
  };
  const define = (target, name, value) =>
    Object.defineProperty(target, name, { value, configurable: false, writable: false });
  define(Math, 'random', () => next() / 4294967296);
  const getRandomValues = (array) => {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    for (let i = 0; i < bytes.length; i++) bytes[i] = next() & 255;
    return array;
  };
  const randomUUID = () => {
    const bytes = getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  };
  define(globalThis, 'crypto', Object.freeze({ getRandomValues, randomUUID }));
  define(globalThis, 'performance', Object.freeze({ now: () => 0, timeOrigin: Date.now() }));
};

const TOOL = Symbol('tool');
globalThis.tool = (definition) => Object.freeze({ ...definition, [TOOL]: true });
globalThis.refuse = (message) => {
  const error = new Error(String(message));
  error.code = 'refused';
  throw error;
};

const manifestOf = (code) => ({
  tools: Object.entries(code.tools ?? {}).map(([name, entry]) => {
    if (!entry?.[TOOL] || typeof entry.run !== 'function')
      throw new Error('tools.' + name + ' must be made with tool({ description, input, run })');
    return { name, description: entry.description, inputSchema: plain(entry.input) };
  }),
  routines: Object.entries(code.routines ?? {}).map(([name, run]) => {
    if (typeof run !== 'function') throw new Error('routines.' + name + ' must be a function');
    return name;
  }),
  context: typeof code.context === 'function',
});

const own = (object, name) => (object && Object.hasOwn(object, name) ? object[name] : undefined);

try {
  const { call, inputs, tools } = await start;
  freezeClock(inputs.now);
  fixRandom(inputs.seed);
  const code = await import('./plan.mjs');
  planLoaded = true;
  if (!call) send({ kind: 'done', result: manifestOf(code) });
  else {
    const ctx = { assignment: Object.freeze(inputs.assignment), now: inputs.now, timeZone: inputs.timeZone };
    for (const name of tools)
      ctx[name] = (step, input) => ask({ kind: 'step', request: { step, tool: name, input: plain(input) } });
    Object.freeze(ctx);
    const run =
      call.kind === 'tool' ? own(code.tools, call.name)?.run
      : call.kind === 'routine' ? own(code.routines, call.name)
      : code.context;
    if (typeof run !== 'function') {
      const error = new Error('the code does not export ' + call.name);
      error.code = 'function_missing';
      throw error;
    }
    const result = await (call.kind === 'context' ? run(ctx) : run(call.input, ctx));
    send({ kind: 'done', result: result === undefined ? null : JSON.parse(JSON.stringify(result)) });
  }
} catch (error) {
  fail(error);
}
`;
