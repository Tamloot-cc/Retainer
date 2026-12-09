import { SANDBOX_IPC } from './sandbox-ipc.js';

export const SANDBOX_PRELUDE =
  SANDBOX_IPC +
  `
let position = 0;
// Positions are taken when the code makes the call, so a retry asks for the same ones.
const effect = (operation, args) => {
  const at = ++position;
  return ask({ kind: 'effect', position: at, operation, args: plain(args) });
};
const read = (operation, args) => ask({ kind: 'read', operation, args: plain(args) });

const cite = (options) => (options && options.source !== undefined ? { source: options.source } : {});
const objectClient = (object) => Object.freeze({
  get: (id) => read('record.get', { object, id }),
  query: (input) => read('record.query', { object, ...plain(input) }),
  aggregate: (input) => read('record.aggregate', { object, ...plain(input) }),
  // The citation travels beside the values, so a field keyed "source" is a value.
  create: (values, options) => effect('record.create', { object, values, ...cite(options) }),
  update: (id, values, options) => effect('record.update', { object, id, values, ...cite(options) }),
});
const tools = new Proxy({}, {
  get: (_, name) => (typeof name === 'string' && name !== 'then'
    ? (input) => effect('tool', { name, input: plain(input) })
    : undefined),
});
const fixed = {
  files: Object.freeze({ text: (id) => read('files.text', { id }) }),
  events: Object.freeze({
    log: (input) => effect('events.log', input),
    content: (id, after) => read('events.content', after ? { id, after } : { id }),
  }),
  remember: (input) => effect('remember', input),
  tools,
  ai: Object.freeze({
    generate: (input) => effect('ai.generate', input),
    agent: (input) => effect('ai.agent', input),
  }),
};
const retainer = new Proxy({}, {
  get: (_, name) => {
    if (typeof name !== 'string' || name === 'then') return undefined;
    return Object.hasOwn(fixed, name) ? fixed[name] : objectClient(name);
  },
});

try {
  const context = await start;
  freezeClock(context.startedAt);
  const main = await loadMain();
  const enrollment = context.enrollment && Object.freeze({
    ...context.enrollment,
    save: (state) => effect('enrollment.save', { state }),
    note: (text) => effect('enrollment.note', { text }),
    wake: (input) => effect('enrollment.wake', input),
    ask: (input) => effect('enrollment.ask', input),
    finish: (input) => effect('enrollment.finish', input),
  });
  const result = await main({ retainer, record: context.record, run: context.run, trigger: context.trigger, ...(enrollment && { enrollment }) });
  send({ kind: 'done', result: result === undefined ? null : result });
} catch (error) {
  fail(error);
}
`;
