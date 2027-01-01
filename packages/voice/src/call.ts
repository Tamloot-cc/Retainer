import { isDeepStrictEqual } from 'node:util';
import {
  type CustomerActionResult,
  type CustomerFinish,
  type CustomerRuntimeApi,
  CustomerRuntimeError,
  type CustomerSession,
  type CustomerTrace,
  type CustomerTranscript,
} from '@retainer/shared';

export type VoiceAction = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** The hand-off that asked for it. */
  handoff?: string;
  invalidArguments?: boolean;
};

export type VoiceEvent =
  | { type: 'ready' }
  /** The agent's side of the line, in real time. It carries silence too. */
  | { type: 'audio'; pcm: Buffer }
  /** A few words, timed from the start of the session. The two sides can overlap. */
  | {
      type: 'transcript';
      role: 'customer' | 'agent';
      text: string;
      startMs: number;
      endMs: number;
    }
  | { type: 'actions'; actions: VoiceAction[] }
  /** The voice model handed work to its backend model, which said something or ended it. */
  | { type: 'handoff'; id: string; state: HandOff['state']; text?: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'lost' };

type HandOff = Extract<CustomerTrace[number], { type: 'handoff' }>;
type TracedAction = Extract<CustomerTrace[number], { type: 'action' }>;
/** An action of the call, as the check for a promised message reads it. */
export type ActionRun = { name: string; input: object; result: CustomerActionResult };

export type CallReview = {
  /** `mailbox` when only a recording answered, `over` when nothing is left to say. */
  state: 'open' | 'stalled' | 'over' | 'mailbox';
  summary: string;
  inputTokens: number;
  outputTokens: number;
};

export type VoiceModel = {
  audio(pcm: Buffer): void;
  /** Tells the agent to speak, optionally with words to say. */
  say(instructions: string, words?: string): void;
  results(results: { id: string; result: CustomerActionResult }[]): void;
  /**
   * Reads the call so far without a word on the line. `saved`, when a promise may
   * be left that did not reach the team: the only messages known to have.
   */
  review(
    transcript: CustomerTranscript,
    signal: AbortSignal,
    saved?: ActionRun[],
  ): Promise<CallReview>;
  /** The message action the agent promised the customer and `actions` does not cover, if any. */
  promised(
    transcript: CustomerTranscript,
    actions: ActionRun[],
    signal: AbortSignal,
  ): Promise<{ action?: VoiceAction; inputTokens: number; outputTokens: number }>;
  /** Stop the session, allowing its last transcript and usage events to arrive. */
  close(): Promise<void> | void;
};

export type VoiceTransport = {
  play(pcm: Buffer): void;
  mark(name: string): void;
  close(message?: string): void;
};

export type CallRecording = {
  input(pcm: Buffer): void;
  output(pcm: Buffer): void;
  stop(): void;
  seal(): Promise<void>;
};

/** Ten seconds of 20 ms frames. */
export const EARLY_FRAMES = 500;
/** After a pause this long, a review decides whether the call is finished. */
const IDLE_MS = 3000;
// A lost completion event must not keep a quiet call open until its hard deadline.
const DELEGATION_QUIET_MS = 20_000;
/** Whether a tool changes or sends something, so its outcome must not be assumed. */
export const hasSideEffect = (tools: CustomerSession['tools'], name: string) =>
  tools.some((t) => t.name === name && (t.effect === 'write' || t.effect === 'send'));
/** People answer a call with a word or two. A first line this long may be a mailbox. */
const LONG_HELLO_MS = 2500;
/** A pause this long starts a new line of the transcript. */
const PAUSE_MS = 1200;

/** A customer louder than a line's usual noise for this long is speaking. */
const SPEECH_MS = 200;
const LINE_NOISE = 1000;

/**
 * The API refuses actions after a call's deadline, so a call that can take a
 * message ends this much earlier, leaving time to save a promised one.
 */
const SAVE_MS = 8000;
/** Of that, what the check and then the action itself keep when an earlier step is slow. */
const CHECK_MS = 2000;
const ACTION_MS = 2000;
/** The API takes a finish of 256 KB, and the transcript goes before the trace. */
const FINISH_BYTES = 250_000;
const TRANSCRIPT_BYTES = 200_000;

/** The newest items that fit. */
export function newest<T>(items: T[], bytes: number) {
  let left = bytes;
  let start = items.length;
  while (start > 0) {
    left -= Buffer.byteLength(JSON.stringify(items[start - 1])) + 1;
    if (left < 0) break;
    start--;
  }
  return items.slice(start);
}

/** The result of some work, or nothing when it takes longer. */
async function within<T>(work: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
  });
  const result = await Promise.race([work, late]);
  clearTimeout(timer);
  return result;
}

/** Whether PCM16 audio holds a voice rather than silence. */
function voiced(pcm: Buffer, level = 300) {
  for (let index = 0; index + 1 < pcm.length; index += 8)
    if (Math.abs(pcm.readInt16LE(index)) > level) return true;
  return false;
}

export async function openCustomerCall({
  id,
  admission,
  callSid,
  api,
  transport,
  connect,
  record,
  timeout = {},
}: {
  id: string;
  admission: string;
  /** The phone call Twilio's stream belongs to, so the API can end it. */
  callSid?: string;
  api: Pick<CustomerRuntimeApi, 'claim' | 'action' | 'finish'>;
  transport: VoiceTransport;
  connect: (session: CustomerSession, event: (event: VoiceEvent) => void) => VoiceModel;
  record?: (token: string) => CallRecording;
  timeout?: {
    claimMs?: number;
    actionMs?: number;
    /** How long to wait for a goodbye to start. */
    goodbyeMs?: number;
    /** How long the agent is quiet once its goodbye is over. */
    quietMs?: number;
    reviewMs?: number;
    openingMs?: number;
  };
}) {
  let claim: Awaited<ReturnType<CustomerRuntimeApi['claim']>>;
  try {
    claim = await api.claim(id, admission, AbortSignal.timeout(timeout.claimMs ?? 1000), callSid);
  } catch {
    transport.close('The call could not start. Please try again.');
    return;
  }
  const { session, token } = claim;
  if (!('greeting' in session.opening)) {
    transport.close();
    return;
  }
  const { greeting, outbound } = session.opening;
  const goodbyeMs = timeout.goodbyeMs ?? 6000;
  const quietMs = timeout.quietMs ?? 1500;
  // What is heard before the model is connected waits here. The person a call
  // was placed to speaks first.
  let early: Buffer[] = [];
  const recording = session.recording ? record?.(token) : undefined;
  const transcript: (CustomerTranscript[number] & { startMs: number; endMs: number })[] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };
  const actionsSeen = new Set<string>();
  const trace: CustomerTrace = [];
  const ran: ActionRun[] = [];
  const messages: Promise<CustomerActionResult>[] = [];
  const messageTools = new Set(
    session.tools.filter(({ message }) => message).map(({ name }) => name),
  );
  let live: VoiceModel;
  let startedAt = 0;
  let heard = false;
  let spoke = false;
  let ending = false;
  let closed = false;
  let drained = false;
  let wasLost = false;
  let running = 0;
  let activity = 0;
  let guided = false;
  const pending = new Map<string, number>();
  const waitingMs = () => Math.max(0, ...pending.values()) - Date.now();
  const awaitingAudio = new Set<HandOff>();
  let firstWords: number | undefined;
  let longHello = false;
  let loudMs = 0;
  let loudAt = -Infinity;
  let spokenAt = -Infinity;
  let marks = 0;
  let finishPromise: Promise<void> | undefined;
  let limit: NodeJS.Timeout | undefined;
  let hardLimit: NodeJS.Timeout | undefined;
  let greetingTimeout: NodeJS.Timeout | undefined;
  let opening: NodeJS.Timeout | undefined;
  let silence: NodeJS.Timeout | undefined;
  let idle: NodeJS.Timeout | undefined;
  let goodbye: NodeJS.Timeout | undefined;

  const now = () => new Date().toISOString();
  const addUsage = (used: typeof usage) => {
    usage.inputTokens += used.inputTokens;
    usage.outputTokens += used.outputTokens;
  };
  const reviewMs = timeout.reviewMs ?? 8000;
  const review = async (saved?: ActionRun[]) => {
    try {
      const result = await live.review(lines(), AbortSignal.timeout(reviewMs), saved);
      addUsage(result);
      return result;
    } catch {
      return undefined;
    }
  };
  const messagesThat = (...outcomes: CustomerActionResult['outcome'][]) =>
    ran.filter(({ name, result }) => messageTools.has(name) && outcomes.includes(result.outcome));
  /**
   * An agent can promise a callback and never save it, or lose the line first.
   * Returns whether a promise may be left that is not known to be saved.
   */
  const savePromised = async (reviewed?: ReturnType<typeof review>) => {
    if (!messageTools.size) return false;
    const actBy = Date.parse(session.limits.deadline) - ACTION_MS;
    const left = () => actBy - Date.now();
    // One still running after this stays unknown: it may have been saved.
    await within(Promise.all(messages), left() - CHECK_MS);
    const unknown = () => messagesThat('unknown').length > 0;
    try {
      // A refusal saved nothing, so the model may correct its input once.
      for (let tries = 0; tries < 2 && left() > 0; tries++) {
        const signal = AbortSignal.timeout(Math.min(left(), reviewMs));
        const { action, ...used } = await live.promised(lines(), ran, signal);
        addUsage(used);
        if (!action) return tries > 0 || unknown();
        if (outbound) {
          const classification = reviewed && (await within(reviewed, left()));
          if (!classification) return true;
          if (classification.state === 'mailbox') return false;
        }
        if (left() <= 0) return true;
        // A new function call ID would bypass API idempotency for an identical message.
        if (
          messagesThat('done', 'pending_review', 'unknown').some(
            ({ name, input }) => name === action.name && isDeepStrictEqual(input, action.input),
          )
        )
          return unknown();
        if ((await runAction(action, true)).outcome !== 'refused') return unknown();
      }
    } catch {
      // Nobody knows what was promised. The call still finishes with its transcript.
    }
    return true;
  };
  /** Agents can say goodbye and not hang up, or miss that a mailbox answered. */
  const hangUpIfOver = async (result?: HandOff) => {
    const turn = activity;
    let words = customerWords();
    let state = (await review())?.state;
    // A person may pick up over the recording while a review runs.
    while (!closed && state === 'mailbox' && words !== customerWords()) {
      words = customerWords();
      state = (await review())?.state;
    }
    if (closed || ending || running) return;
    const mailbox = state === 'mailbox' && outbound;
    if (!mailbox && (activity !== turn || waitingMs() > 0)) return;
    if (mailbox || state === 'over') {
      // Speech reaches the transcript about a second after it is heard.
      if (speechPending()) active();
      else void finish(mailbox ? 'voicemail' : undefined);
      return;
    }
    if (!state || !spoke || guided || speechPending()) return;
    // The backend can supply text without the caller hearing anything.
    const action =
      result &&
      trace.findLast((e): e is TracedAction => e.type === 'action' && e.handoff === result.id);
    if (action && hasSideEffect(session.tools, action.name)) {
      guided = true;
      live.say(
        `The last tool returned ${action.outcome}. If the caller is waiting for an answer, give only the verified result now. Respect privacy and any instruction to stay silent. Never repeat the action or infer what changed.`,
      );
    } else if (state === 'stalled') {
      guided = true;
      live.say(
        'The caller paused after acknowledging you. Offer one useful next step briefly. Do not repeat a question, run a tool, or assume consent.',
      );
    }
  };
  const customerWords = () =>
    transcript
      .filter(({ role }) => role === 'customer')
      .reduce((n, { text }) => n + text.length, 0);
  const speaking = () => Date.now() - spokenAt < PAUSE_MS;
  // At a greeting or hang-up boundary, give even the first syllable time to register.
  const speechPending = () => speaking() || Date.now() - loudAt < SPEECH_MS;
  const lines = () =>
    transcript
      .map(({ role, text, at, endMs }) => ({
        role,
        text: text.trim().slice(0, 8000),
        at,
        endedAt: new Date(startedAt + endMs).toISOString(),
      }))
      .filter(({ text }) => text);
  const finish = (forced?: CustomerFinish['outcome'], disconnect = true) => {
    if (finishPromise) return finishPromise;
    closed = true;
    for (const timer of [limit, hardLimit, greetingTimeout, opening, silence, idle, goodbye])
      clearTimeout(timer);
    finishPromise = (async () => {
      // A silent agent may be listening to a mailbox. End the phone call now,
      // without making Twilio play its fallback message into the recording.
      const silentOutbound = outbound && !spoke;
      if (disconnect) {
        const error = spoke
          ? 'The call could not finish.'
          : 'The agent could not start speaking. Please try again.';
        transport.close(forced === 'failed' && !silentOutbound ? error : undefined);
      }
      recording?.stop();
      await live?.close();
      drained = true;
      let outcome = forced ?? (heard ? 'answered' : 'abandoned');
      // Even at the greeting deadline, classify the last words before keeping audio.
      const checkMailbox = outbound && heard && outcome === 'failed';
      const reviewed = outcome === 'answered' || checkMailbox ? review() : undefined;
      const saving = heard && spoke && outcome !== 'voicemail' ? savePromised(reviewed) : undefined;
      let result = await reviewed;
      if (outbound && result?.state === 'mailbox') outcome = 'voicemail';
      // The agent may have told the customer it was saved, and the first summary believed it.
      if ((await saving) && outcome === 'answered') {
        result = await review(messagesThat('done', 'pending_review'));
        if (outbound && result?.state === 'mailbox') outcome = 'voicemail';
      }
      const summary = outcome === 'answered' ? (result?.summary ?? '').slice(0, 1000) : '';
      // A mailbox heard no conversation, so no audio of it is kept.
      if (outcome !== 'voicemail') await recording?.seal().catch(() => undefined);
      const said = outcome === 'voicemail' ? [] : newest(lines(), TRANSCRIPT_BYTES);
      const did = trace.map((entry) =>
        entry.type === 'handoff' ? { ...entry, text: entry.text.trim().slice(0, 4000) } : entry,
      );
      const left = FINISH_BYTES - Buffer.byteLength(JSON.stringify(said));
      const full = {
        outcome,
        summary,
        transcript: said,
        trace: outcome === 'voicemail' ? [] : newest(did.slice(-300), left),
        usage,
      };
      await api
        .finish(id, token, full)
        .catch((error: unknown) => {
          const refused = error instanceof CustomerRuntimeError && error.status < 500;
          if (!refused) return api.finish(id, token, full);
          // An API that refuses the trace, such as an older one, still gets the conversation.
          const transcript = said.map(({ role, text, at }) => ({ role, text, at }));
          return api.finish(id, token, { outcome, summary, transcript, usage });
        })
        .catch(() => undefined);
    })();
    return finishPromise;
  };
  const failGreeting = () => {
    if (closed || spoke) return;
    void finish('failed');
  };
  /** Hangs up once what the agent is saying has ended and has been heard. */
  const hangUpAfter = (ms: number) => {
    clearTimeout(goodbye);
    // An earlier mark no longer ends the call: the agent has spoken since.
    marks++;
    goodbye = setTimeout(() => {
      transport.mark(`goodbye-${marks}`);
      // The line may be gone and never confirm the mark.
      goodbye = setTimeout(() => void finish(), goodbyeMs);
    }, ms);
  };
  const end = (instructions?: string) => {
    if (ending || closed) return;
    ending = true;
    clearTimeout(opening);
    clearTimeout(silence);
    clearTimeout(idle);
    if (!spoke) return void finish();
    if (instructions) live.say(instructions);
    hangUpAfter(goodbyeMs);
  };
  /** Someone spoke or an action ended: the line is not quiet. */
  const active = (silentResult?: HandOff) => {
    activity++;
    clearTimeout(silence);
    clearTimeout(idle);
    if (ending || closed || running) return;
    const wait = waitingMs();
    if (heard) idle = setTimeout(() => void hangUpIfOver(silentResult), Math.max(IDLE_MS, wait));
    silence = setTimeout(
      () =>
        speechPending() ? active() : end('The line has been quiet. Say one short goodbye now.'),
      Math.max(session.limits.silenceSeconds * 1000, wait),
    );
  };

  async function runAction(action: VoiceAction, afterCall?: true): Promise<CustomerActionResult> {
    const { id: key, name, input, handoff } = action;
    const tool = session.tools.find((tool) => tool.name === name);
    const entry: TracedAction = {
      type: 'action',
      key,
      name,
      ...(handoff && { handoff }),
      at: now(),
      outcome: 'unknown',
      ...(afterCall && { afterCall }),
    };
    trace.push(entry);
    const run: ActionRun = { name, input, result: { outcome: 'unknown' } };
    ran.push(run);
    const ended = (result: CustomerActionResult) => {
      entry.outcome = result.outcome;
      entry.endedAt = now();
      run.result = result;
      return result;
    };
    if (action.invalidArguments)
      return ended({ outcome: 'refused', reason: 'Supply the arguments as a JSON object.' });
    if (!tool || (ending && !afterCall)) return ended({ outcome: tool?.end ? 'done' : 'refused' });
    if (tool.voicemail) {
      void finish('voicemail');
      return ended({ outcome: 'done' });
    }
    if (tool.end) {
      end();
      return ended({ outcome: 'done' });
    }
    const result = callApi(action);
    if (messageTools.has(name)) messages.push(result);
    return ended(await result);
  }
  async function callApi({ id: key, name, input }: VoiceAction): Promise<CustomerActionResult> {
    const controller = new AbortController();
    const result = await within(
      api.action(id, token, name, key, input, controller.signal).catch(() => undefined),
      timeout.actionMs ?? 20_000,
    );
    if (!result) controller.abort();
    return result ?? { outcome: 'unknown' };
  }
  const runActions = async (actions: VoiceAction[]) => {
    running++;
    activity++;
    clearTimeout(silence);
    clearTimeout(idle);
    const results: Parameters<VoiceModel['results']>[0] = [];
    for (const action of actions) {
      // The call may have ended earlier in this batch, at a mailbox.
      if (closed) break;
      if (actionsSeen.has(action.id)) continue;
      actionsSeen.add(action.id);
      results.push({ id: action.id, result: await runAction(action) });
    }
    running--;
    if (closed) return;
    if (results.length) live.results(results);
    active();
  };
  const addWords = ({ role, text, startMs, endMs }: Extract<VoiceEvent, { startMs: number }>) => {
    const index = transcript.findLastIndex((line) => line.role === role);
    const last = transcript[index];
    // Speech over this line leaves it whole; an answer to it ends it.
    const answered = last && transcript.slice(index + 1).some((line) => line.startMs >= last.endMs);
    if (last && !answered && startMs - last.endMs < PAUSE_MS) {
      last.text += text;
      last.endMs = endMs;
    } else {
      // Keep the last exchange for the promise check even on a long call.
      if (transcript.length === 250) transcript.shift();
      transcript.push({
        role,
        text,
        startMs,
        endMs,
        at: new Date(startedAt + startMs).toISOString(),
      });
    }
  };

  const addHandOff = ({ id, state, text }: Extract<VoiceEvent, { type: 'handoff' }>) => {
    let entry = trace.find(
      (entry): entry is HandOff => entry.type === 'handoff' && entry.id === id,
    );
    if (!entry) {
      entry = { type: 'handoff', id, at: now(), state, text: '' };
      trace.push(entry);
    }
    entry.state = state;
    entry.endedAt = state === 'open' ? undefined : now();
    if (state === 'open') {
      pending.set(id, Date.now() + DELEGATION_QUIET_MS);
      awaitingAudio.delete(entry);
    } else {
      pending.delete(id);
      if (state === 'completed') awaitingAudio.add(entry);
    }
    if (text) entry.text += `${text}\n`;
    if (!closed && startedAt) active(state === 'open' ? undefined : entry);
  };

  const event = (event: VoiceEvent) => {
    if (drained) return;
    if (event.type === 'usage') addUsage(event);
    if (event.type === 'handoff') addHandOff(event);
    if (event.type === 'transcript') {
      addWords(event);
      if (event.role === 'customer') heard = true;
    }
    // While closing, only collect the final words, hand-offs and usage. No more actions or audio.
    if (closed) return;
    switch (event.type) {
      case 'ready':
        if (startedAt) break;
        // The model's clock starts with the first audio it is sent, which waited here.
        startedAt = Date.now() - early.reduce((ms, { length }) => ms + length / 48, 0);
        for (const pcm of early) listen(pcm);
        early = [];
        if (outbound) {
          // The model answers the person's first words by itself. If none come, it opens.
          const openIfQuiet = () => {
            if (speechPending()) {
              opening = setTimeout(openIfQuiet, PAUSE_MS);
              return;
            }
            live.say(
              'Nobody has spoken yet. Introduce the business and ask for the person now. Use only the parts of this greeting consistent with the identity and privacy rules above.',
              greeting,
            );
          };
          opening = setTimeout(openIfQuiet, timeout.openingMs ?? 2000);
          break;
        }
        live.say('The customer is on the line. Greet them now with these words.', greeting);
        break;
      case 'audio':
        transport.play(event.pcm);
        recording?.output(event.pcm);
        if (!voiced(event.pcm)) break;
        for (const handoff of awaitingAudio) handoff.nextAudioAt = now();
        awaitingAudio.clear();
        spoke = true;
        clearTimeout(greetingTimeout);
        clearTimeout(opening);
        if (ending) hangUpAfter(quietMs);
        else active();
        break;
      case 'transcript':
        if (event.role === 'customer') {
          // The model answers by itself, or stays silent through a mailbox's greeting.
          guided = false;
          clearTimeout(opening);
          firstWords ??= event.startMs;
          if (outbound && !spoke && !longHello && event.endMs - firstWords > LONG_HELLO_MS) {
            longHello = true;
            void hangUpIfOver();
          }
        }
        active();
        break;
      case 'actions':
        void runActions(event.actions).catch(() => void finish('failed'));
        break;
      case 'lost':
        wasLost = true;
        void finish('failed');
        break;
    }
  };
  const listen = (pcm: Buffer) => {
    loudMs = voiced(pcm, LINE_NOISE) ? loudMs + pcm.length / 48 : 0;
    if (loudMs) loudAt = Date.now();
    if (loudMs >= SPEECH_MS) spokenAt = loudAt;
    recording?.input(pcm);
    live.audio(pcm);
  };
  const allowed = Date.parse(session.limits.deadline) - Date.now();
  const spare = messageTools.size ? Math.min(SAVE_MS, allowed / 6) : 0;
  const remaining = allowed - spare;
  hardLimit = setTimeout(() => void finish(), Math.max(0, remaining));
  const reserve = Math.min(goodbyeMs + quietMs, Math.ceil(remaining / 3));
  limit = setTimeout(
    () =>
      end('This call has reached its time limit. Stop, and say one short goodbye to the person.'),
    Math.max(0, remaining - reserve),
  );
  try {
    live = connect(session, (value) => queueMicrotask(() => event(value)));
    greetingTimeout = setTimeout(failGreeting, 10_000);
  } catch {
    await finish('failed');
    return;
  }
  return {
    audio(pcm: Buffer) {
      if (closed) return;
      if (startedAt) listen(pcm);
      else if (early.length < EARLY_FRAMES) early.push(pcm);
    },
    played(name: string) {
      if (ending && name === `goodbye-${marks}`) void finish();
    },
    stop() {
      return finish(wasLost ? 'failed' : undefined, false);
    },
  };
}
