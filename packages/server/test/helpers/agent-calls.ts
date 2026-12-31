import type {
  AgentDefinition,
  CustomerActionResult,
  CustomerFinish,
  CustomerSession,
} from '@retainer/shared';
import { expireCall } from '../../src/agents/call-end.js';
import { sweepAgentCalls } from '../../src/worker/agent-calls.js';
import { newCallSid, newPhone, VOICE_SECRET, whatsappWorld } from './agent-whatsapp.js';
import { type agentWorld, call, required } from './agents.js';
import type { TestDatabase } from './db.js';

const RUNTIME = '/v1/voice-agents/runtime/conversations';
export type CallEvent = Record<string, unknown> & {
  callId: string;
  outcome: string;
  reason: string | null;
};

/** The voice runtime on one call: it claims, uses tools and finishes, over the real routes. */
export class Speaker {
  token = '';
  session!: CustomerSession;
  private keys = 0;
  constructor(
    readonly id: string,
    readonly admission: string,
    readonly callSid: string | undefined,
    private readonly request: (path: string, token: string, body: unknown) => Promise<Response>,
  ) {}

  tryClaim() {
    return this.request(`${RUNTIME}/${this.id}/claim`, VOICE_SECRET, {
      admission: this.admission,
      ...(this.callSid && { callSid: this.callSid }),
    });
  }
  async claim() {
    const response = await this.tryClaim();
    if (response.status !== 200) throw new Error(`claim: ${await response.text()}`);
    const body = (await response.json()) as { token: string; session: CustomerSession };
    this.token = body.token;
    this.session = body.session;
    return this;
  }
  tryAct(tool: string, input: unknown, key = `call-${++this.keys}`) {
    return this.request(`${RUNTIME}/${this.id}/actions/${tool}`, this.token, { key, input });
  }
  async act(tool: string, input: unknown, key?: string) {
    const response = await this.tryAct(tool, input, key);
    if (response.status !== 200) throw new Error(`action: ${await response.text()}`);
    return (await response.json()) as CustomerActionResult;
  }
  post(path: string, body: unknown) {
    return this.request(`${RUNTIME}/${this.id}/${path}`, this.token, body);
  }
  tryFinish(finish: Partial<CustomerFinish> = {}) {
    return this.request(`${RUNTIME}/${this.id}/finish`, this.token, {
      outcome: 'answered',
      summary: 'They spoke.',
      transcript: [
        { role: 'agent', text: 'Hello, this is the clinic.', at: new Date().toISOString() },
        { role: 'customer', text: 'Hello. Tuesday works.', at: new Date().toISOString() },
      ],
      ...finish,
    });
  }
  async finish(finish?: Partial<CustomerFinish>) {
    const response = await this.tryFinish(finish);
    if (response.status !== 200) throw new Error(`finish: ${await response.text()}`);
    return (await response.json()) as { outcome: string; eventId: string | null };
  }
}

/** A WhatsApp world whose number also takes and places calls. */
export async function phoneWorld<W extends World = World>(
  db: TestDatabase,
  make?: Parameters<typeof whatsappWorld<W>>[1],
  deps?: Parameters<typeof whatsappWorld<W>>[2],
) {
  const w = await whatsappWorld<W>(db, make, deps);
  const { owner, workspaceId, twilio, line } = w;
  const request = async (path: string, token: string, body: unknown) =>
    w.app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const phone = (changes: Partial<AgentDefinition['channels']['phone'] & object> = {}) =>
    ({
      numberId: line.id,
      instructions: 'Speak warmly and briefly.',
      greeting: 'Hello, this is the clinic.',
      language: 'en',
      ...changes,
    }) as NonNullable<AgentDefinition['channels']['phone']>;
  /** An agent that calls, with no trigger. */
  const calling = (changes: Parameters<typeof phone>[0] = {}): Partial<AgentDefinition> => ({
    tools: ['query_records', 'upsert_record', 'phone_call'],
    channels: { phone: phone(changes) },
  });
  /** An agent that also answers whoever calls. */
  const answers = (changes: Parameters<typeof phone>[0] = {}): Partial<AgentDefinition> => ({
    ...calling(changes),
    triggers: [
      { name: 'calls', on: { kind: 'phone' }, do: { start: { goal: 'Help the caller.' } } },
    ],
  });

  /** Somebody calls a number. The answer is a speaker, or null when they hear "unavailable". */
  async function ring(
    from: string | undefined,
    options: { sid?: string; to?: string } = {},
  ): Promise<Speaker | null> {
    const sid = options.sid ?? newCallSid();
    const response = await w.post('/agents/hooks/twilio/call', {
      CallSid: sid,
      Direction: 'inbound',
      To: options.to ?? line.number,
      ...(from && { From: from }),
    });
    const twiml = await response.text();
    if (response.status !== 200) throw new Error(`call: ${twiml}`);
    const value = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(twiml)?.[1];
    const id = value('id');
    if (!id) {
      if (!twiml.includes('unavailable')) throw new Error(twiml);
      return null;
    }
    return new Speaker(id, required(value('admission')), sid, request);
  }
  /** The phone of the last placed call is answered. */
  const pickUp = (index = -1) => {
    const placed = required(twilio.placed.at(index));
    return new Speaker(placed.stream.id, placed.stream.admission, undefined, request);
  };
  const callback = (url: string, fields: Record<string, string>) => {
    const { pathname, search } = new URL(url);
    return w.post(`${pathname}${search}`, fields);
  };
  /** Twilio reports how the last placed call ended. */
  const reportCall = (status: string, index = -1) => {
    const placed = required(twilio.placed.at(index));
    return callback(placed.callbacks.status, { CallSid: placed.sid, CallStatus: status });
  };
  const detect = (answeredBy: string, index = -1) => {
    const placed = required(twilio.placed.at(index));
    return callback(required(placed.callbacks.detection), {
      CallSid: placed.sid,
      AnsweredBy: answeredBy,
    });
  };

  const calls = (jobId: string) =>
    owner<
      {
        id: string;
        status: string;
        outcome: string | null;
        run_id: string | null;
        event_id: string | null;
        direction: string;
      }[]
    >`select id,status,outcome,run_id,event_id,direction from customer_conversations
      where assignment_id=${jobId} order by created_at,id`;
  const callEvents = async (jobId: string) =>
    (await w.inbox(jobId))
      .filter(({ kind }) => kind === 'call')
      .map(({ payload }) => payload as CallEvent);
  const onCall = async (jobId: string) =>
    (
      await owner`select 1 from assignment_runs where assignment_id=${jobId} and kind='call' and state='leased'`
    ).length === 1;
  /** Time passes until a ring is over, or a stream is lost for good. */
  const lapse = (id: string) => owner`update customer_conversations set
      admission_expires_at=case when status='ringing' then now()-interval '1 second' else admission_expires_at end,
      deadline=case when status='open' then now()-interval '2 minutes' else deadline end
    where id=${id}`;
  const expire = (id: string) => expireCall(w.sql, workspaceId, id);
  const sweep = () => sweepAgentCalls(w.sql);

  /** An assignment that has just called somebody. */
  async function dialed(
    options: { definition?: Partial<AgentDefinition>; to?: string; about?: string } = {},
  ) {
    const to = options.to ?? newPhone();
    const agent = await w.agent({ ...calling(), ...options.definition });
    const id = await w.start(agent.id, options.about ? { about: options.about } : {});
    const placed = await w.run(id, [callTo(to)]);
    return { id, to, agentId: agent.id, ended: placed.ended };
  }
  return {
    ...w,
    phone,
    calling,
    answers,
    ring,
    pickUp,
    reportCall,
    detect,
    phoneCalls: calls,
    callEvents,
    onCall,
    lapse,
    expire,
    sweep,
    dialed,
  };
}
type World = Awaited<ReturnType<typeof agentWorld>>;

export const callTo = (
  to: string,
  brief = 'Offer Tuesday at ten.',
  opening = 'Hi, it is the clinic.',
) => call('phone_call', { to, brief, opening });
