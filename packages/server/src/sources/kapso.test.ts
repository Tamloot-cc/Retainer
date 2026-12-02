import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  authenticated,
  classify,
  kapsoMessage,
  providerPhone,
  replyWindow,
  textPayload,
  webhookObservation,
} from './kapso.js';

const phone = '+972501234567';
const source = {
  id: 'wamid.received',
  type: 'text',
  timestamp: '1795881600',
  from: phone.slice(1),
  text: { body: 'Hello' },
  kapso: { direction: 'inbound', origin: 'cloud_api' },
};
const parse = (input: unknown) => kapsoMessage.parse(input);

describe('WhatsApp message evidence', () => {
  it('matches documented direction-specific phone fields in CRM format', () => {
    expect(providerPhone('972501234567')).toBe(phone);
    expect(providerPhone('US.13491208655302741918')).toBeUndefined();
    expect(classify(parse(source))).toMatchObject({
      recipient: phone,
      opensWindow: true,
      text: 'Hello',
    });
    expect(
      classify(
        parse({
          ...source,
          to: '14155550123',
          kapso: { direction: 'outbound', origin: 'business_app' },
        }),
      ),
    ).toMatchObject({ recipient: '+14155550123', opensWindow: false });
  });

  it('uses the lookup counterparty when the direction-specific address is absent', () => {
    const metadata = { ...source.kapso, phone_number: phone.slice(1) };
    expect(classify(parse({ ...source, from: null, kapso: metadata }))).toMatchObject({
      recipient: phone,
      opensWindow: true,
    });
    expect(classify(parse({ ...source, from: '14155550123', kapso: metadata }))).toBeUndefined();
  });

  it('requires consistent known origin and counterparties', () => {
    const message = parse({ ...source, kapso: { direction: 'inbound' } });
    expect(classify(message)).toBeUndefined();
    expect(classify(message, { direction: 'inbound', origin: 'cloud_api' })).toBeDefined();
    expect(
      classify(parse(source), { direction: 'inbound', origin: 'history_sync' }),
    ).toBeUndefined();
    expect(classify(parse(source), { direction: 'outbound', origin: 'cloud_api' })).toBeUndefined();
    expect(
      classify(parse(source), { direction: 'inbound', counterparty: '+14155550123' }),
    ).toBeUndefined();
  });

  it('keeps a signed conversation number when the message address is absent', () => {
    const envelope = {
      phone_number_id: '1234',
      conversation: { phone_number: phone.slice(1) },
      message: { ...source, from: null },
    };
    const signed = webhookObservation(envelope, 'whatsapp.message.received', '1234');
    expect(signed?.evidence.counterparty).toBe(phone);
    expect(classify(parse(source), signed?.evidence)).toMatchObject({ recipient: phone });
    expect(classify(parse({ ...source, from: '14155550123' }), signed?.evidence)).toBeUndefined();
    expect(
      webhookObservation(
        {
          ...envelope,
          message: {
            ...envelope.message,
            kapso: { ...source.kapso, phone_number: '14155550123' },
          },
        },
        'whatsapp.message.received',
        '1234',
      ),
    ).toBeUndefined();
  });

  it('classifies history and excludes groups, calls and media text', () => {
    expect(
      classify(parse({ ...source, kapso: { direction: 'inbound', origin: 'history_sync' } })),
    ).toMatchObject({ source: 'history_sync', opensWindow: false });
    expect(classify(parse({ ...source, group_id: 'group' }))).toBeUndefined();
    expect(classify(parse({ ...source, type: 'call' }))).toMatchObject({
      opensWindow: false,
      text: undefined,
    });
    expect(classify(parse({ ...source, type: 'audio' }))).toMatchObject({
      opensWindow: true,
      text: undefined,
    });
  });

  it('authenticates bytes and refuses batches and a different business number', () => {
    const body = { phone_number_id: '1234', message: source };
    const raw = Buffer.from(JSON.stringify(body));
    const sig = createHmac('sha256', 'secret').update(raw).digest('hex');
    expect(authenticated(raw, sig, 'secret')).toBe(true);
    expect(authenticated(Buffer.concat([raw, Buffer.from(' ')]), sig, 'secret')).toBe(false);
    expect(webhookObservation(body, 'whatsapp.message.received', '1234')?.messageId).toBe(
      source.id,
    );
    expect(webhookObservation(body, 'whatsapp.message.received', '4321')).toBeUndefined();
    expect(
      webhookObservation(
        {
          ...body,
          message: { ...source, kapso: { ...source.kapso, phone_number: '+14155550105' } },
        },
        'whatsapp.message.received',
        '1234',
      ),
    ).toBeUndefined();
    const failed = {
      ...body,
      message: {
        ...source,
        kapso: { ...source.kapso, direction: 'outbound', status: 'failed' },
      },
    };
    expect(webhookObservation(failed, 'whatsapp.message.sent', '1234')).toBeUndefined();
    expect(webhookObservation(failed, 'whatsapp.message.failed', '1234')?.evidence.failed).toBe(
      true,
    );
    expect(
      webhookObservation({ ...body, messages: [source] }, 'whatsapp.message.received', '1234'),
    ).toBeUndefined();
  });
});

describe('WhatsApp replies', () => {
  it('uses an exclusive 24-hour deadline, rejects future contact and honors the latest cutoff', () => {
    const inbound = new Date('2026-11-28T12:00:00Z');
    const now = new Date(inbound.getTime() + 86_400_000);
    expect(replyWindow(inbound, null, now)).toBe(false);
    expect(replyWindow(inbound, null, new Date(now.getTime() - 1))).toBe(true);
    expect(replyWindow(now, null, inbound)).toBe(false);
    expect(replyWindow(inbound, inbound, inbound)).toBe(false);
    expect(replyWindow(inbound, new Date(inbound.getTime() - 1), inbound)).toBe(true);
  });

  it('counts characters and rejects blank text', () => {
    expect(textPayload.safeParse(' \n ').success).toBe(false);
    expect(textPayload.safeParse('💬'.repeat(4096)).success).toBe(true);
    expect(textPayload.safeParse('a'.repeat(4097)).success).toBe(false);
  });
});
