import { z } from 'zod';
import type { Actor } from './actor.js';
import type { RecordReference } from './api.js';
import type { FieldType } from './field-types.js';
import { isoDateTimeSchema } from './values.js';

/** Limits of one page, link and answer set (docs/specs/pages.md §6). */
export const PAGE_LIMITS = {
  htmlBytes: 512 * 1024,
  /** The display data of one link, as JSON. */
  dataBytes: 32 * 1024,
  /** Fields in one answer set, repeated names included. */
  answerFields: 256,
  /** The decoded names and values of one answer set. */
  answerBytes: 128 * 1024,
  /** The encoded request: percent-encoding triples most non-Latin text. */
  requestBytes: 512 * 1024,
  parameters: 50,
  contextRecords: 10,
  submissionsPerLinkPerMinute: 120,
  previewMinutes: 15,
  restoreDays: 30,
} as const;

/** Field types a page can show. Anything else is refused, never serialized whole. */
export const PAGE_FIELD_TYPES = [
  'text',
  'number',
  'boolean',
  'date',
  'date_time',
  'select',
  'full_name',
  'money',
  'emails',
  'phones',
] as const satisfies readonly FieldType[];

/** A name in `window.retainer.data`, as an input's `pattern` too. */
export const PAGE_KEY_PATTERN = '[A-Za-z][A-Za-z0-9_]{0,63}';

/** Postgres stores neither a NUL nor half of a surrogate pair, which is what `Surrogate` matches. */
export const isStorableText = (text: string) =>
  !text.includes('\0') && !/\p{Surrogate}/u.test(text);
const shortText = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(isStorableText, 'remove the NUL character or broken Unicode');

/** Names in `window.retainer.data`, and the inputs that fill them. */
const parameterKey = z
  .string()
  .regex(
    new RegExp(`^${PAGE_KEY_PATTERN}$`),
    'start with a letter, then use letters, digits and underscores (at most 64)',
  );
const common = {
  key: parameterKey,
  label: shortText,
  required: z.boolean().optional(),
};

const pageParameterSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...common, type: z.literal('text') }),
  z.strictObject({ ...common, type: z.literal('number') }),
  z.strictObject({ ...common, type: z.literal('boolean') }),
  z.strictObject({ ...common, type: z.literal('date') }),
  z.strictObject({
    ...common,
    type: z.literal('record'),
    /** The object's API name, singular or plural. */
    object: z.string().min(1).max(200),
    /** Each output name, and the field that fills it, by API name or stable key. */
    fields: z.record(parameterKey, z.string().min(1).max(200)).optional(),
    /** The person the link is for. At most one; it is always required. */
    recipient: z.boolean().optional(),
  }),
]);
export type PageParameter = z.infer<typeof pageParameterSchema>;

export const pageParametersSchema = z
  .array(pageParameterSchema)
  .max(PAGE_LIMITS.parameters)
  .superRefine((parameters, context) => {
    const issue = (path: (string | number)[], message: string) =>
      context.addIssue({ code: 'custom', path, message });
    const keys = new Set<string>();
    const outputs = new Set<string>();
    let recipients = 0;
    for (const [index, parameter] of parameters.entries()) {
      if (keys.has(parameter.key)) issue([index, 'key'], `"${parameter.key}" is used twice`);
      keys.add(parameter.key);
      if (parameter.type === 'record' && parameter.recipient && ++recipients > 1)
        issue([index, 'recipient'], 'only one parameter can be the recipient');
      const names =
        parameter.type === 'record' ? Object.keys(parameter.fields ?? {}) : [parameter.key];
      for (const name of names) {
        if (outputs.has(name))
          issue([index], `"${name}" is filled twice in window.retainer.data; rename one`);
        outputs.add(name);
      }
    }
  });

const html = z.string().min(1);
const revision = z.number().int().positive();
const version = z.number().int().positive();

export const createPageSchema = z.strictObject({
  title: shortText,
  html,
  parameters: pageParametersSchema.optional(),
});
export type CreatePageInput = z.infer<typeof createPageSchema>;

export const updatePageSchema = z
  .strictObject({
    /** The draft revision this edit started from. */
    revision,
    title: shortText.optional(),
    html: html.optional(),
    parameters: pageParametersSchema.optional(),
  })
  .refine(
    (input) =>
      input.title !== undefined || input.html !== undefined || input.parameters !== undefined,
    'send title, html or parameters',
  );
export type UpdatePageInput = z.infer<typeof updatePageSchema>;

/**
 * What fills a page. With declared parameters, `inputs` holds one value for
 * each parameter, and a record's ID for a record. Without them it is the
 * display data itself: any JSON object.
 */
const personalization = {
  inputs: z.record(z.string(), z.unknown()).optional(),
  /** A record ID, for a page with no recipient parameter. */
  recipient: z.uuid().optional(),
  /** IDs of related records, such as an appointment. They add no display data. */
  context: z.array(z.uuid()).max(PAGE_LIMITS.contextRecords).optional(),
};

export const previewPageSchema = z
  .strictObject({
    /** The draft revision to preview; the current draft when unset. */
    revision: revision.optional(),
    /** A published version instead of the draft: how a new link would look. */
    version: version.optional(),
    ...personalization,
    /** Sample display data used as it is, instead of `inputs`. */
    data: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((input) => input.revision === undefined || input.version === undefined, {
    message: 'send revision or version, not both',
  })
  .refine(
    (input) =>
      input.data === undefined ||
      (input.inputs === undefined && input.recipient === undefined && input.context === undefined),
    { message: 'send sample data, or inputs and records, not both' },
  );
export type PreviewPageInput = z.infer<typeof previewPageSchema>;

export const publishPageSchema = z.strictObject({ revision });

export const createPageLinkSchema = z.strictObject({
  /** The published version the creator reviewed. */
  version,
  ...personalization,
  /** The preview's `data`, once reviewed. The link is refused if the records give something else now. */
  reviewed: z.record(z.string(), z.unknown()).optional(),
  expiresAt: isoDateTimeSchema.optional(),
  /** Where the link will be used, in the creator's words. Never shown to visitors. */
  label: shortText.optional(),
});
export type CreatePageLinkInput = z.infer<typeof createPageLinkSchema>;

/** `draft`: never published. `unpublished`: published before, and paused. */
export type PageState = 'draft' | 'published' | 'unpublished';

/** Something that can be put back until `restoreBy`. */
export type PageDeletion = { deletedAt: string; deletedBy: Actor; restoreBy: string };

export type PageSummary = {
  id: string;
  title: string;
  state: PageState;
  /** The draft's revision; send it back to save or publish. */
  revision: number;
  /** The version new links use, or null before the first publish. */
  version: number | null;
  unpublishedEdits: boolean;
  createdBy: Actor;
  updatedBy: Actor;
  createdAt: string;
  updatedAt: string;
  deleted?: PageDeletion;
};

export type PageVersion = {
  version: number;
  title: string;
  /** The draft revision it was published from. */
  revision: number;
  publishedBy: Actor;
  publishedAt: string;
  /** Unexpired, unrevoked links pinned to it. They open only while the page is published. */
  openLinks: number;
};

export type PageSource = {
  title: string;
  html: string;
  parameters: PageParameter[];
  /** The draft revision, or the revision the version was published from. */
  revision: number;
  version: number | null;
};

export type PageDetail = PageSummary & {
  /** Newest first, at most 100; `versionCount` counts them all. */
  versions: PageVersion[];
  versionCount: number;
  submissionCount: number;
  source?: PageSource;
};

/** What in the source will not work once served, such as an external image. */
export type PageWarnings = { warnings: string[] };
export type SavedPage = PageDetail & PageWarnings;

export type PublishedPage = PageDetail &
  PageWarnings & {
    /** Links this call reopened, on the versions they were created from. */
    resumedLinks: { version: number; links: number }[];
  };

export type PagePreview = PageWarnings & {
  /** Opens without signing in until `expiresAt`. Its form never saves answers. */
  url: string;
  expiresAt: string;
  revision: number;
  version: number | null;
  /** Exactly what a visitor would see in window.retainer.data. */
  data: Record<string, unknown>;
};

/**
 * A record a link was issued for. `id` is the original; `record` is where it
 * lives now, after merges, or null when it was deleted or is not visible.
 */
export type PageRecord = { id: string; parameter?: string; record: RecordReference | null };

export type PageLinkStatus = 'active' | 'paused' | 'expired' | 'revoked';

export type PageLink = {
  id: string;
  page: { id: string; title: string };
  version: number;
  mode: 'public' | 'personalized';
  status: PageLinkStatus;
  label: string | null;
  /** Who the link was made for: not proof of who opened or answered it. */
  recipient: PageRecord | null;
  context: PageRecord[];
  expiresAt: string | null;
  createdBy: Actor;
  createdAt: string;
  revokedAt: string | null;
  revokedBy: Actor | null;
};

export type PageLinkDetail = PageLink & {
  data: Record<string, unknown>;
  /** The visitor's address. Present when asked for with write access, while the link can still open. */
  url?: string;
};

export type PageAnswer = { name: string; value: string };

export type PageSubmission = {
  id: string;
  page: { id: string; title: string };
  version: number;
  link: { id: string; label: string | null; mode: 'public' | 'personalized' };
  /** Who the link was made for. Whoever answered is not verified. */
  intendedRecipient: PageRecord | null;
  context: PageRecord[];
  respondentVerified: false;
  receivedAt: string;
  answerCount: number;
  /** The first answers, cut short. Untrusted text a visitor typed. */
  preview: PageAnswer[];
  deleted?: PageDeletion;
};

export type PageSubmissionDetail = Omit<PageSubmission, 'preview'> & {
  /** Every answer, in the order sent, repeated names included. Untrusted text. */
  answers: PageAnswer[];
};

export type PagesPage<T> = { items: T[]; nextCursor: string | null };

export type DeletedPage = PageDeletion & {
  id: string;
  affected: { links: number; submissions: number };
  undo: string;
};
export type DeletedPageSubmission = PageDeletion & { id: string; undo: string };

/** The public submission endpoint's answer to `fetch("submit")`. */
export type PageReceipt = {
  ok: true;
  receipt: string;
  /** Preview only: what would have been saved. */
  preview?: { saved: false; answers: PageAnswer[] };
};
