import { z } from 'zod';
import { isoDateTimeSchema, MAX_TEXT } from './values.js';

/** The longest full text an event may carry (an email's body, a transcript), in characters. */
export const EVENT_CONTENT_MAX = 256_000;

export const WHATSAPP_REGISTRATION_ID = '72dd67a0-4824-4657-9c72-92a39a7a4586';
export const RESEND_INBOX_REGISTRATION_ID = '0ced3312-0fca-40da-aad8-3c0e43e764a7';

/** Fixed enumeration bounds; provider cursors and contact data never belong here. */
export const sourceScanSchema = z
  .strictObject({
    scanId: z.uuid(),
    mode: z.enum(['created', 'updated']),
    from: isoDateTimeSchema,
    through: isoDateTimeSchema,
  })
  .refine((v) => Date.parse(v.from) <= Date.parse(v.through), { message: 'invalid scan bounds' });
export type SourceScan = z.infer<typeof sourceScanSchema>;
export type SourceSyncStatus = {
  lastSuccessfulScanAt: string | null;
  activeScan: (SourceScan & { generation: number; startedAt: string }) | null;
  pendingItems: number;
  failedItems: number;
};

export const sourceEventCorrectionFields = z.strictObject({
  title: z.string().trim().min(1).max(500).nullable().optional(),
  summary: z.string().max(MAX_TEXT).nullable().optional(),
});

export const sourceEventCorrectionSchema = sourceEventCorrectionFields.refine(
  ({ title, summary }) => title !== undefined || summary !== undefined,
  { message: 'Supply a title or summary correction' },
);
export type SourceEventCorrection = z.infer<typeof sourceEventCorrectionSchema>;

export type SourceEventCorrectionResult = {
  eventId: string;
  sourceItemId: string;
  title: string | null;
  summary: string | null;
};

/** Managed imports use the release’s binding and field keys. */
export type SourceEventImport = {
  sourceItemId: string;
  providerRevision?: string;
  expectedRevisionId: string | null;
  contentDigest?: string;
  /** Whether the account sent the message. Required from a threaded source, refused from others. */
  outbound?: boolean;
  event: {
    binding: string;
    occurredAt: string;
    title: string;
    summary?: string;
    /** The full text behind the event (a transcript, a message body), at most EVENT_CONTENT_MAX characters. */
    content?: string;
    fields?: Record<string, unknown>;
    /** One entry per person. Phones are tried when none of the emails matches. */
    participants?: {
      email?: string;
      otherEmails?: string[];
      phones?: string[];
      name?: string;
      contacted?: boolean;
    }[];
    about?: string[];
    /** Skip an event not imported yet when nobody in it is already in the workspace. */
    onlyKnownPeople?: boolean;
    /** Remember who nobody matched, so `awaitedSourceItems` lists this item once they are in the workspace. */
    awaitPeople?: boolean;
  };
};
export type SourceEventResult = {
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
export type SourceItemView = {
  taskWriteRevision: number;
  sourceItemId: string;
  sourceAccountId: string;
  externalId: string;
  state: string;
  providerRevision: string | null;
  revisionId: string | null;
  eventId: string | null;
  contentDigest: string | null;
};

/** Whether a workspace email address is free (docs/specs/extensions-resend-inbox.md §11.3). */
export type InboxAddressCheck = {
  /** What follows the @ in every address on this server. */
  domain: string;
  /** The full address, or null when the name is invalid or there is nothing to suggest. */
  address: string | null;
  available: boolean;
  reason?: 'invalid' | 'unavailable';
  /** The format rules, with `invalid`. */
  message?: string;
};
