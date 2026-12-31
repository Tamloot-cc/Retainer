import { randomBytes, randomUUID } from 'node:crypto';
import type { AgentDefinition } from '@retainer/shared';
import twilioSdk from 'twilio';
import { AgentCalls } from '../../src/agents/calls.js';
import { AgentWhatsApp, type AgentWhatsAppProvider } from '../../src/agents/whatsapp-send.js';
import type { AppDeps } from '../../src/api/app.js';
import { type CustomerDialer, CustomerSendRefused } from '../../src/channel-runtime/provider.js';
import { createRecord } from '../../src/records/service.js';
import { agentWorld, required } from './agents.js';
import { startTestApp } from './app.js';
import type { TestDatabase } from './db.js';

const ORIGIN = 'https://retainer.example.test';
const TWILIO = { accountSid: `AC${'a'.repeat(32)}`, authToken: 'synthetic-twilio-auth-token' };
export const newCallSid = () => `CA${randomBytes(16).toString('hex')}`;
export const VOICE_SECRET = 'synthetic-voice-runtime-secret-0123456789';
export const newSid = () => `SM${randomBytes(16).toString('hex')}`;
let phones = 0;
/** A number no other test of the file uses. */
export const newPhone = () => `+1202555${String(1000 + ++phones).slice(-4)}`;

export type FakeText = {
  sid: string;
  from: string;
  to: string;
  body: string | null;
  template: { sid: string; variables: Record<string, string> } | null;
  statusCallback: string;
};

/** Twilio as an agent's message meets it. */
export class FakeTwilio {
  accepted: FakeText[] = [];
  requests = 0;
  /** What it does next: accept; accept but lose the answer; or refuse. */
  mode: 'accept' | 'lose' | 'refuse' = 'accept';
  /** Runs once the message is accepted and before the answer returns. */
  before: ((message: FakeText) => Promise<unknown>) | undefined;
  /** Runs before the message reaches Twilio. */
  gate: (() => Promise<unknown>) | undefined;
  approved = new Map<string, unknown>();
  typed: string[] = [];
  /** The calls it placed, and the ones it was asked to end. */
  placed: (Parameters<CustomerDialer['place']>[0] & { sid: string })[] = [];
  ended: string[] = [];

  private async take(message: Omit<FakeText, 'sid'>) {
    await this.gate?.();
    this.requests++;
    if (this.mode === 'refuse')
      throw new CustomerSendRefused('Twilio refused the message', false, 21211);
    const sent = { sid: newSid(), ...message };
    this.accepted.push(sent);
    await this.before?.(sent);
    if (this.mode === 'lose') throw new Error('the connection was lost');
    return { messageSid: sent.sid, status: 'queued' };
  }

  dialer: CustomerDialer = {
    place: async (request) => {
      await this.gate?.();
      this.requests++;
      if (this.mode === 'refuse')
        throw new CustomerSendRefused('Twilio refused the call', false, 21211);
      const placed = { sid: newCallSid(), ...request };
      this.placed.push(placed);
      await this.beforeCall?.(placed);
      if (this.mode === 'lose') throw new Error('the connection was lost');
      return { callSid: placed.sid };
    },
    end: async (callSid) => void this.ended.push(callSid),
  };
  /** Runs once a call is placed and before the answer returns. */
  beforeCall: ((call: FakeTwilio['placed'][number]) => Promise<unknown>) | undefined;

  provider: AgentWhatsAppProvider = {
    text: ({ from, to, body, statusCallback }) =>
      this.take({ from, to, body, template: null, statusCallback }),
    templates: {
      lookup: async (sid) => {
        const content = this.approved.get(sid);
        if (!content) throw new Error('No approved WhatsApp template returned');
        return content as never;
      },
      send: ({ from, to, sid, variables, statusCallback }) =>
        this.take({
          from,
          to,
          body: null,
          template: { sid, variables },
          statusCallback: required(statusCallback),
        }),
    },
    typing: async (message) => void this.typed.push(message),
  };
}

type Base = Awaited<ReturnType<typeof agentWorld>>;
type Options = NonNullable<Parameters<typeof agentWorld>[3]>;

/**
 * An agent world with a WhatsApp number, a fake Twilio and the signed webhooks
 * of the app. `make` builds the world it adds them to.
 */
export async function whatsappWorld<W extends Base = Base>(
  db: TestDatabase,
  make: (options: Options) => Promise<W> = (options) =>
    agentWorld(db, 'resend_inbox', undefined, options) as Promise<W>,
  /** What else the server has, such as a store for recordings. */
  deps: Omit<AppDeps, 'sql'> = {},
) {
  const twilio = new FakeTwilio();
  let whatsapp!: AgentWhatsApp;
  const w = await make({
    whatsapp: (sql) => {
      whatsapp = new AgentWhatsApp(sql, twilio.provider, ORIGIN);
      return whatsapp;
    },
    calls: (sql, bind) =>
      new AgentCalls(sql, {
        voice: {
          secret: VOICE_SECRET,
          origin: 'https://voice.example.test',
          model: { provider: 'openai', model: 'gpt-live-1.1', voice: 'marin' },
          voices: ['marin', 'cedar'],
        },
        dialer: twilio.dialer,
        authToken: TWILIO.authToken,
        publicOrigin: ORIGIN,
        ringSeconds: 30,
        detection: true,
        bind,
        limits: { callMinutes: 100_000, deploymentCallMinutes: 100_000, simultaneousCalls: 1000 },
      }),
  });
  const { owner, workspaceId } = w;
  async function addNumber() {
    const number = newPhone();
    const [row] = await owner<{ id: string }[]>`insert into customer_numbers
        (workspace_id,number,provider,provider_id,assigned_by,whatsapp)
      values(${workspaceId},${number},'twilio',${`PN${randomBytes(16).toString('hex')}`},
        ${owner.json({ type: 'user', id: 'operator' })},true) returning id`;
    return { id: required(row).id, number };
  }
  const line = await addNumber();
  const { app } = startTestApp(db, {
    ...deps,
    publicOrigin: ORIGIN,
    agents: {
      twilio: TWILIO,
      service: w.agents,
      whatsapp,
      calls: w.calls,
      runtime: () => w.runtime,
    },
  });

  /** A signed form webhook, as Twilio posts it. */
  async function post(path: string, fields: Record<string, string>, token = TWILIO.authToken) {
    const url = new URL(path, ORIGIN).href;
    const form = { AccountSid: TWILIO.accountSid, ...fields };
    return app.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-twilio-signature': twilioSdk.getExpectedTwilioSignature(token, url, form),
      },
      body: new URLSearchParams(form).toString(),
    });
  }
  /** A person writes to a number. */
  const write = (
    from: string,
    text: string,
    options: { sid?: string; to?: string; extra?: Record<string, string>; token?: string } = {},
  ) =>
    post(
      '/agents/hooks/twilio/message',
      {
        MessageSid: options.sid ?? newSid(),
        To: `whatsapp:${options.to ?? line.number}`,
        From: `whatsapp:${from}`,
        Body: text,
        NumMedia: '0',
        ...options.extra,
      },
      options.token,
    );
  /** Twilio reports what became of a message. */
  const report = (sent: FakeText, status: string, errorCode?: string) => {
    const url = new URL(sent.statusCallback);
    return post(`${url.pathname}${url.search}`, {
      MessageSid: sent.sid,
      MessageStatus: status,
      From: `whatsapp:${sent.from}`,
      To: `whatsapp:${sent.to}`,
      ...(errorCode && { ErrorCode: errorCode }),
    });
  };

  const channel = (id = line.id): Partial<AgentDefinition> => ({
    tools: ['query_records', 'whatsapp_send', 'whatsapp_template_send'],
    channels: { whatsapp: { numberId: id } },
  });
  const answering: Partial<AgentDefinition> = {
    ...channel(),
    triggers: [
      { name: 'whatsapp', on: { kind: 'whatsapp' }, do: { start: { goal: 'Answer them.' } } },
    ],
  };
  async function template(
    content: Partial<{ name: string; body: string; variables: string[] }> = {},
  ) {
    const sid = `HX${randomBytes(16).toString('hex')}`;
    const full = {
      name: 'visit_reminder',
      language: 'en',
      body: 'Hello {{1}}, see you soon.',
      variables: ['1'],
      buttons: [],
      ...content,
    };
    const [row] = await owner<{ id: string }[]>`insert into whatsapp_templates
        (workspace_id,sid,content,created_by)
      values(${workspaceId},${sid},${owner.json(full)},${owner.json(w.caller.actor)}) returning id`;
    twilio.approved.set(sid, full);
    return { id: required(row).id, sid, content: full };
  }
  const person = async (phone: string, name = 'Dana Levi') => {
    const [first = '', last = ''] = name.split(' ');
    return (await createRecord(w.sql, w.caller, 'person', { name: { first, last }, phones: phone }))
      .record.id;
  };
  const assignments = (planId: string) =>
    owner<{ id: string; state: string; about_id: string | null }[]>`
      select id,state,about_id from assignments where agent_id=${planId} order by started_at,id`;
  const holder = async (phone: string, numberId = line.id) =>
    (
      await owner<{ assignment_id: string }[]>`select assignment_id from assignment_threads
        where workspace_id=${workspaceId} and provider='whatsapp' and account_id=${numberId}
          and provider_thread_id=${phone}`
    )[0]?.assignment_id;
  const messages = (phone: string) =>
    owner<{ key: string; direction: string; status: string | null; text: string | null }[]>`
      select m.key,m.direction,m.status,m.text from whatsapp_number_messages m
        join whatsapp_number_chats c on c.id=m.chat_id
      where c.workspace_id=${workspaceId} and c.contact=${phone} order by m.sent_at,m.id`;
  /** What a run waits for, since a chat's pause is not what these tests are about. */
  const skipPause = (assignmentId: string) =>
    owner`update assignments set next_run_at=clock_timestamp() where id=${assignmentId}
      and next_run_at is not null`;
  /** Runs an assignment once the person was silent long enough. */
  const run: Base['run'] = async (assignmentId, script) => {
    await owner`update assignment_inbox set received_at=received_at-interval '1 minute'
      where assignment_id=${assignmentId}`;
    await skipPause(assignmentId);
    return w.run(assignmentId, script);
  };
  return {
    ...w,
    app,
    run,
    skipPause,
    twilio,
    whatsapp,
    line,
    addNumber,
    post,
    write,
    report,
    channel,
    answering,
    template,
    person,
    assignments,
    holder,
    messages,
    id: randomUUID,
  };
}
