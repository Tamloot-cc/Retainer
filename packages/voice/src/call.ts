import type {
  CustomerActionResult,
  CustomerFinish,
  CustomerRuntimeApi,
  CustomerSession,
} from '@retainer/shared';
import type { CutOff } from './playback.js';

export type VoiceEvent =
  | { type: 'ready' }
  | { type: 'audio'; pcm: Buffer; item?: string }
  | { type: 'speech' }
  | { type: 'speech_end' }
  | { type: 'response_start'; goodbye?: boolean }
  | { type: 'response_failed' }
  | { type: 'transcript'; role: 'customer' | 'agent'; text: string }
  | { type: 'response'; calls: { id: string; name: string; input: Record<string, unknown> }[] }
  | { type: 'goodbye' }
  | { type: 'summary'; text: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'lost' };

export type VoiceModel = {
  audio(pcm: Buffer): void;
  say(instructions?: string, options?: { tools?: boolean; goodbye?: boolean }): void;
  toolResult(id: string, result: CustomerActionResult): void;
  interrupt(cut: CutOff): void;
  summarize(transcript: CustomerFinish['transcript']): void;
  close(): void;
};

export type VoiceTransport = {
  play(pcm: Buffer, item?: string): void;
  /** Stops the model's audio and returns the reply it cut off, if any. */
  clear(): CutOff | undefined;
  mark(name: string): void;
  close(message?: string): void;
};

export type CallRecording = {
  input(pcm: Buffer): void;
  output(pcm: Buffer): void;
  clear(): void;
  seal(): Promise<void>;
};

/** Ten seconds of 20 ms frames. */
export const EARLY_FRAMES = 500;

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
    goodbyeMs?: number;
    summaryMs?: number;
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
  // The person a call was placed to speaks first, often before the model is
  // connected, so their first words wait here until it is.
  let early: Buffer[] = [];
  const recording = session.recording ? record?.(token) : undefined;
  const transcript: CustomerFinish['transcript'] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };
  const actionsSeen = new Set<string>();
  let live: VoiceModel;
  let ready = false;
  let greeted = false;
  let speech = false;
  let ending = false;
  let closed = false;
  let wasLost = false;
  let summary = '';
  let finishPromise: Promise<void> | undefined;
  let completeSummary: (() => void) | undefined;
  let limit: NodeJS.Timeout;
  let hardLimit: NodeJS.Timeout;
  let greetingTimeout: NodeJS.Timeout | undefined;
  let opening: NodeJS.Timeout | undefined;
  let silence: NodeJS.Timeout | undefined;
  let goodbye: NodeJS.Timeout | undefined;
  let playbackMark = false;
  let idleMark: string | undefined;
  let playbackSequence = 0;
  let speaking = false;
  let actionBatches = 0;
  let clearingAudio = false;

  const finish = (forced?: CustomerFinish['outcome'], disconnect = true) => {
    if (finishPromise) return finishPromise;
    closed = true;
    clearTimeout(limit);
    clearTimeout(hardLimit);
    clearTimeout(greetingTimeout);
    clearTimeout(opening);
    clearTimeout(silence);
    clearTimeout(goodbye);
    const outcome = forced ?? (speech ? 'answered' : 'abandoned');
    finishPromise = (async () => {
      if (disconnect)
        transport.close(outcome === 'failed' ? 'The call could not finish.' : undefined);
      // A mailbox heard no conversation: nothing to summarize, and no audio is kept.
      if (speech && ready && outcome !== 'failed' && outcome !== 'voicemail') {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeout.summaryMs ?? 3000);
          completeSummary = () => {
            clearTimeout(timer);
            resolve();
          };
          live.summarize(transcript);
        });
      }
      live?.close();
      if (outcome !== 'voicemail') await recording?.seal().catch(() => undefined);
      await api.finish(id, token, { outcome, summary, transcript, usage }).catch(() => undefined);
    })();
    return finishPromise;
  };
  const failGreeting = () => {
    if (closed || greeted) return;
    void finish('failed', false);
    transport.close('The agent could not start speaking. Please try again.');
  };
  const requestGoodbye = (instructions: string, atLimit = false) => {
    if (ending || closed) return;
    ending = true;
    clearTimeout(opening);
    clearTimeout(silence);
    if (!ready) {
      void finish('failed');
      return;
    }
    if (!greeted) {
      void finish();
      return;
    }
    clearingAudio = true;
    if (atLimit) {
      transport.clear();
      recording?.clear();
    }
    live.say(instructions, { tools: false, goodbye: true });
    goodbye = setTimeout(() => void finish(), timeout.goodbyeMs ?? 6000);
  };
  const stopSilence = () => {
    clearTimeout(silence);
    idleMark = undefined;
  };
  const startSilence = () => {
    stopSilence();
    if (ending || closed || speaking || actionBatches) return;
    silence = setTimeout(
      () => requestGoodbye('Say a short goodbye because the line has been quiet.'),
      session.limits.silenceSeconds * 1000,
    );
  };
  const waitForPlayback = () => {
    if (speaking || actionBatches) return;
    stopSilence();
    idleMark = `idle-${++playbackSequence}`;
    transport.mark(idleMark);
  };

  async function runAction(call: Extract<VoiceEvent, { type: 'response' }>['calls'][number]) {
    // The call may have ended earlier in this batch, at a mailbox.
    if (closed || actionsSeen.has(call.id)) return;
    actionsSeen.add(call.id);
    const tool = session.tools.find(({ name }) => name === call.name);
    if (!tool || ending) {
      live.toolResult(call.id, { outcome: 'refused' });
      return;
    }
    if (tool.voicemail) {
      void finish('voicemail');
      return;
    }
    if (tool.end) {
      live.toolResult(call.id, { outcome: 'done' });
      requestGoodbye('Say a naturally worded, short goodbye now.');
      return;
    }
    const waited = timeout.actionMs ?? 20_000;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      api.action(id, token, call.name, call.id, call.input, controller.signal).catch(() => ({
        outcome: 'unknown' as const,
      })),
      new Promise<CustomerActionResult>((resolve) => {
        timer = setTimeout(() => {
          resolve({ outcome: 'unknown' });
          controller.abort();
        }, waited);
      }),
    ]);
    clearTimeout(timer);
    if (!closed) live.toolResult(call.id, result);
  }

  const event = (event: VoiceEvent) => {
    if (event.type === 'usage') {
      usage.inputTokens += event.inputTokens;
      usage.outputTokens += event.outputTokens;
    }
    if (event.type === 'summary') {
      summary = event.text.trim().slice(0, 1000);
      completeSummary?.();
    }
    if (event.type === 'lost') {
      wasLost = true;
      if (closed) completeSummary?.();
      else void finish('failed');
    }
    if (closed) return;
    switch (event.type) {
      case 'ready':
        if (ready) break;
        ready = true;
        if (outbound) {
          greeted = true;
          clearTimeout(greetingTimeout);
          for (const pcm of early) listen(pcm);
          early = [];
          // The model answers the person's first words by itself. If none come, it opens.
          opening = setTimeout(
            () => live.say(`Open the call now with words like: ${JSON.stringify(greeting)}`),
            timeout.openingMs ?? 2000,
          );
          break;
        }
        live.say(`Greet the customer now with this greeting: ${JSON.stringify(greeting)}`, {
          tools: false,
        });
        break;
      case 'audio':
        if (clearingAudio) break;
        clearTimeout(greetingTimeout);
        transport.play(event.pcm, event.item);
        recording?.output(event.pcm);
        break;
      case 'response_start':
        if (ending && !event.goodbye) break;
        clearingAudio = false;
        stopSilence();
        break;
      case 'response_failed':
        if (!greeted) failGreeting();
        else if (ending) void finish();
        else waitForPlayback();
        break;
      case 'speech':
        speech = true;
        speaking = true;
        clearTimeout(opening);
        stopSilence();
        if (!ending) {
          clearingAudio = true;
          const cut = transport.clear();
          if (cut) live.interrupt(cut);
          recording?.clear();
        }
        break;
      case 'speech_end':
        speaking = false;
        startSilence();
        break;
      case 'transcript':
        if (event.text.trim() && transcript.length < 250)
          transcript.push({
            role: event.role,
            text: event.text.slice(0, 8000),
            at: new Date().toISOString(),
          });
        break;
      case 'response':
        if (ending) break;
        clearingAudio = false;
        if (!greeted) {
          greeted = true;
          clearTimeout(greetingTimeout);
          waitForPlayback();
          break;
        }
        if (event.calls.length) {
          stopSilence();
          actionBatches++;
          void (async () => {
            try {
              for (const call of event.calls) await runAction(call);
            } finally {
              actionBatches--;
            }
            if (!actionBatches && !ending && !closed) live.say();
          })().catch(() => void finish('failed'));
        } else waitForPlayback();
        break;
      case 'goodbye':
        if (ending && !playbackMark) {
          playbackMark = true;
          transport.mark('goodbye');
        }
        break;
    }
  };
  const listen = (pcm: Buffer) => {
    recording?.input(pcm);
    live.audio(pcm);
  };
  const remaining = Date.parse(session.limits.deadline) - Date.now();
  hardLimit = setTimeout(() => void finish(), Math.max(0, remaining));
  const reserve = Math.min(timeout.goodbyeMs ?? 6000, Math.ceil(remaining / 3));
  limit = setTimeout(
    () => {
      requestGoodbye('Say a short goodbye because this call has reached its time limit.', true);
    },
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
      if (ending || closed) return;
      if (greeted) listen(pcm);
      else if (outbound && early.length < EARLY_FRAMES) early.push(pcm);
    },
    played(name: string) {
      if (ending && playbackMark && name === 'goodbye') void finish();
      else if (name === idleMark) startSilence();
    },
    stop() {
      return finish(wasLost ? 'failed' : undefined, false);
    },
  };
}
