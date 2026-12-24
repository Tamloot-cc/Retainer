import { SANDBOX_IPC } from './sandbox-ipc.js';

export const JOB_SANDBOX_PRELUDE =
  SANDBOX_IPC +
  `
const read = (operation, args) => ask({ kind: 'read', request: { operation, args: plain(args) } });
const effect = (intent, kind, operation, input) =>
  ask({ kind: 'effect', request: { intent: plain(intent), kind, operation, input: plain(input) } });
const retainer = Object.freeze({
  records: Object.freeze({
    get: (object, id) => read('records.get', { object, id }),
    query: (object, input) => read('records.query', { object, ...plain(input) }),
    context: (object, id, options) => read('records.context', { object, id, ...plain(options) }),
    timeline: (object, id, query) => read('records.timeline', { object, id, ...plain(query) }),
    remember: (intent, object, id, text, source) =>
      effect(intent, 'record_write', 'records.remember', { object, id, text, source }),
    upsert: (intent, object, values, source) =>
      effect(intent, 'record_write', 'records.upsert', { object, values, source }),
    patch: (intent, object, id, values, source) =>
      effect(intent, 'record_write', 'records.patch', { object, id, values, source }),
  }),
  events: Object.freeze({
    content: (object, id) => read('events.content', { object, id }),
  }),
  calendar: Object.freeze({
    get: (query) => read('calendar.get', plain(query)),
  }),
  whatsapp: Object.freeze({
    send: (intent, request) => effect(intent, 'whatsapp', 'whatsapp.send', request),
  }),
  calls: Object.freeze({
    place: (intent, request) => effect(intent, 'call', 'calls.place', request),
  }),
  pages: Object.freeze({
    link: (intent, request) => effect(intent, 'page_link', 'pages.link', request),
  }),
  tools: Object.freeze({
    call: (intent, name, input) => effect(intent, 'tool', name, input),
    dispatchRetry: (actionId) => ask({ kind: 'dispatch-retry', actionId }),
  }),
  model: (intent, request) => effect(intent, 'model', 'model.generate', request),
  agent: (intent, request) => effect(intent, 'agent_call', 'agent.turn', request),
  members: (ids) => read('members', { ids }),
  history: (cursor) => read('history', { cursor }),
  validateEnding: (ending) => ask({ kind: 'validate-ending', ending: plain(ending) }),
});

try {
  const context = await start;
  freezeClock(context.run.now);
  const main = await loadMain();
  const report = await main(Object.freeze({ ...context, retainer }));
  send({ kind: 'done', result: report });
} catch (error) {
  fail(error);
}
`;
