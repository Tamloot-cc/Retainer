import type { CustomerModel } from '@retainer/shared';

/** What Twilio is asked for and answers, whichever agent asks. `twilio.ts` carries it out. */

/** A provider refusal: `retry` when it was only a rate limit, so the stored reply may be sent again. */
export class CustomerSendRefused extends Error {
  constructor(
    message: string,
    readonly retry: boolean,
    /** The provider's numeric code, when it gave one. */
    readonly code?: number,
  ) {
    super(message);
  }
}

/** Sends one WhatsApp text. Throws CustomerSendRefused when the provider definitely refused it. */
export type CustomerMessageSender = (message: {
  from: string;
  to: string;
  body: string;
}) => Promise<void>;

/** A temporary address for a file a customer sent, which opens without credentials. */
export type CustomerMediaLink = (media: { message: string; media: string }) => Promise<string>;

/**
 * Shows typing in the chat of a message a customer sent, for up to 25 seconds. Also marks it read.
 * Nothing reaches the provider after `deadlineAt`, so typing never shows up behind the answer.
 */
export type CustomerTypingSender = (message: string, deadlineAt: number) => Promise<void>;

/** Places and ends calls at the provider. `place` throws CustomerSendRefused on a definite refusal. */
export type CustomerDialer = {
  place(call: {
    from: string;
    to: string;
    /** The voice runtime's stream, with the conversation and its one-use admission. */
    stream: { url: string; id: string; admission: string };
    callbacks: { status: string; detection?: string };
    ringSeconds: number;
    maxSeconds: number;
  }): Promise<{ callSid: string }>;
  end(callSid: string): Promise<void>;
};

/** Twilio's terminal call statuses (spec §6). */
export const CALL_STATUSES = ['completed', 'busy', 'no-answer', 'failed', 'canceled'] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];

/** The runtime's model, with the agent's own voice when the runtime offers it. */
export const voiceModel = (
  { model, voices }: { model: CustomerModel; voices?: readonly string[] | undefined },
  voice: string | undefined,
): CustomerModel => (voice && voices?.includes(voice) ? { ...model, voice } : model);
