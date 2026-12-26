import { EVENT_CONTENT_MAX, isoDateTimeSchema } from '@retainer/shared';
import { z } from 'zod';
import { parseHandle } from '../memory/handles.js';
import { phoneTail } from '../records/derive.js';

export const sourceBindingSchema = z.strictObject({
  accountId: z.string().min(1).max(500).optional(),
  sharing: z.literal('workspace'),
});
export const reserveSourceSchema = z.strictObject({
  sourceAccountId: z.uuid(),
  externalId: z.string().min(1).max(500),
});
export const reserveSourceBatchSchema = z
  .strictObject({
    sourceAccountId: z.uuid(),
    externalIds: z.array(z.string().min(1).max(500)).min(1).max(30),
  })
  .refine((input) => new Set(input.externalIds).size === input.externalIds.length, {
    message: 'duplicate source identities',
  });
const emailAddress = z
  .email()
  .max(320)
  .transform((s) => s.toLowerCase());
const phoneNumbers = z
  .array(
    z
      .string()
      .max(64)
      .refine(
        (s) => {
          const handle = parseHandle(s);
          return handle?.kind === 'phone' && phoneTail(handle.value) !== null;
        },
        { message: 'not a full phone number' },
      ),
  )
  .max(200);

export const prepareSourceSchema = z.strictObject({
  participants: z
    .array(
      z
        .email()
        .max(320)
        .transform((s) => s.toLowerCase()),
    )
    .max(200),
});
export const sourceUnavailableSchema = z
  .strictObject({
    status: z.enum(['unavailable', 'deleted']),
    evidence: z.enum(['provider_event', 'definitive_lookup']).optional(),
  })
  .refine((input) => input.status !== 'deleted' || input.evidence !== undefined, {
    message: 'deletion requires verified provider evidence',
  });
export const sourceEventSchema = z.strictObject({
  sourceItemId: z.uuid(),
  providerRevision: z.string().min(1).max(500).optional(),
  expectedRevisionId: z.uuid().nullable(),
  contentDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  /** Whether the account sent the message; only a threaded source says. */
  outbound: z.boolean().optional(),
  event: z.strictObject({
    binding: z.string().min(1).max(40),
    occurredAt: isoDateTimeSchema,
    title: z.string().max(500),
    summary: z.string().optional(),
    content: z.string().min(1).max(EVENT_CONTENT_MAX).optional(),
    fields: z.record(z.string(), z.unknown()).default({}),
    participants: z
      .array(
        z
          .strictObject({
            email: emailAddress.optional(),
            /** The same person's other addresses. */
            otherEmails: z.array(emailAddress).max(200).optional(),
            /** The same person's numbers, tried when no email matches. */
            phones: phoneNumbers.optional(),
            name: z.string().max(200).optional(),
            /** Trusted provider evidence, accepted only from a release-pinned ingestion function. */
            contacted: z.boolean().default(false),
          })
          .refine((p) => p.email || p.otherEmails?.length || p.phones?.length, {
            message: 'give an email or a phone',
          }),
      )
      .max(200)
      .default([]),
    about: z.array(z.uuid()).max(200).default([]),
    /** Skip an event not imported yet when nobody in it is already in the workspace. */
    onlyKnownPeople: z.boolean().optional(),
    /** Remember who nobody matched, so a scan can find this item once they are in the workspace. */
    awaitPeople: z.boolean().optional(),
  }),
});
export type SourceEventInput = z.infer<typeof sourceEventSchema>;
export type SourceResult = {
  sourceItemId: string;
  revisionId: string;
  eventId: string;
  created: boolean;
  unchanged: boolean;
  stale?: boolean;
  previousEventId?: string;
  contentDigest: string;
  invalidated: {
    retractedAssertions: number;
    recomputedRecordIds: string[];
    hiddenFactIds: string[];
  };
};

export const sourceTaskBatchSchema = z
  .strictObject({
    expectedTaskRevision: z.number().int().nonnegative(),
    expectedRevisionId: z.uuid().nullable(),
    tasks: z
      .array(
        z.strictObject({
          externalId: z.string().min(1).max(500),
          title: z.string().min(1).max(20000),
          status: z.enum(['open', 'done']),
          contactEmails: z.array(emailAddress).max(200),
          /** Tried when no email matches. */
          contactPhones: phoneNumbers.optional(),
        }),
      )
      .max(500),
    complete: z.boolean(),
  })
  .refine((input) => new Set(input.tasks.map((t) => t.externalId)).size === input.tasks.length, {
    message: 'duplicate task identities',
  });
