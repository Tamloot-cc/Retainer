import type {
  CustomerActionResult,
  CustomerFinish,
  CustomerRuntimeApi,
  CustomerSession,
  CustomerTranscript,
} from '@retainer/shared';

export type VoiceAction = { id: string; name: string; input: Record<string, unknown> };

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
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'lost' };

export type CallReview = {
  /** `mailbox` when only a recording answered, `over` when nothing is left to say. */
  state: 'open' | 'over' | 'mailbox';
  summary: string;
  inputTokens: number;
  outputTokens: number;
};

export type VoiceModel = {
  audio(pcm: Buffer): void;
  /** Tells the agent to speak, optionally with words to say. */
  say(instructions: string, words?: string): void;
  results(results: { id: string; result: CustomerActionResult }[]): void;
  /** Reads the call so far without a word on the line. */
  review(transcript: CustomerTranscript, signal: AbortSignal): Promise<CallReview>;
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
/** People answer a call with a word or two. A first line this long may be a mailbox. */
const LONG_HELLO_MS = 2500;
/** A pause this long starts a new line of the transcript. */
const PAUSE_MS = 1200;

/** A customer louder than a line's usual noise for this long is speaking. */
const SPEECH_MS = 200;
const LINE_NOISE = 1000;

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

  const review = async () => {
    try {
      const signal = AbortSignal.timeout(timeout.reviewMs ?? 8000);
      const result = await live.review(lines(), signal);
      usage.inputTokens += result.inputTokens;
      usage.outputTokens += result.outputTokens;
      return result;
    } catch {
      return undefined;
    }
  };
  /** Agents can say goodbye and not hang up, or miss that a mailbox answered. */
  const hangUpIfOver = async () => {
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
    if (!mailbox && (state !== 'over' || activity !== turn)) return;
    // Speech reaches the transcript about a second after it is heard.
    if (speechPending()) active();
    else void finish(mailbox ? 'voicemail' : undefined);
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
      .map(({ role, text, at }) => ({ role, text: text.trim().slice(0, 8000), at }))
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
      const checkMailbox = silentOutbound && heard && outcome === 'failed';
      const result = outcome === 'answered' || checkMailbox ? await review() : undefined;
      if (outbound && result?.state === 'mailbox') outcome = 'voicemail';
      const summary = outcome === 'answered' ? (result?.summary ?? '').slice(0, 1000) : '';
      // A mailbox heard no conversation, so no audio of it is kept.
      if (outcome !== 'voicemail') await recording?.seal().catch(() => undefined);
      await api
        .finish(id, token, { outcome, summary, transcript: lines(), usage })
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
  const active = () => {
    activity++;
    clearTimeout(silence);
    clearTimeout(idle);
    if (ending || closed || running) return;
    if (heard) idle = setTimeout(() => void hangUpIfOver(), IDLE_MS);
    silence = setTimeout(
      () => (speaking() ? active() : end('The line has been quiet. Say one short goodbye now.')),
      session.limits.silenceSeconds * 1000,
    );
  };

  async function runAction({ id: key, name, input }: VoiceAction): Promise<CustomerActionResult> {
    const tool = session.tools.find((tool) => tool.name === name);
    if (!tool || ending) return { outcome: tool?.end ? 'done' : 'refused' };
    if (tool.voicemail) {
      void finish('voicemail');
      return { outcome: 'done' };
    }
    if (tool.end) {
      end();
      return { outcome: 'done' };
    }
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      api.action(id, token, name, key, input, controller.signal).catch(() => ({
        outcome: 'unknown' as const,
      })),
      new Promise<CustomerActionResult>((resolve) => {
        timer = setTimeout(() => {
          resolve({ outcome: 'unknown' });
          controller.abort();
        }, timeout.actionMs ?? 20_000);
      }),
    ]);
    clearTimeout(timer);
    return result;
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
    } else if (transcript.length < 250)
      transcript.push({
        role,
        text,
        startMs,
        endMs,
        at: new Date(startedAt + startMs).toISOString(),
      });
  };

  const event = (event: VoiceEvent) => {
    if (drained) return;
    if (event.type === 'usage') {
      usage.inputTokens += event.inputTokens;
      usage.outputTokens += event.outputTokens;
    }
    if (event.type === 'transcript') {
      addWords(event);
      if (event.role === 'customer') heard = true;
    }
    // While closing, only collect the final words and usage. No more actions or audio.
    if (closed) return;
    switch (event.type) {
      case 'ready':
        if (startedAt) break;
        startedAt = Date.now();
        for (const pcm of early) listen(pcm);
        early = [];
        if (outbound) {
          // The model answers the person's first words by itself. If none come, it opens.
          const openIfQuiet = () => {
            if (speechPending()) {
              opening = setTimeout(openIfQuiet, PAUSE_MS);
              return;
            }
            live.say('Nobody has spoken yet. Open the call now with these words.', greeting);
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
        spoke = true;
        clearTimeout(greetingTimeout);
        clearTimeout(opening);
        if (ending) hangUpAfter(quietMs);
        else active();
        break;
      case 'transcript':
        if (event.role === 'customer') {
          // The model answers by itself, or stays silent through a mailbox's greeting.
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
  const remaining = Date.parse(session.limits.deadline) - Date.now();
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
