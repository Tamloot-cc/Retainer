import { z } from 'zod';
import type { Actor } from './actor.js';
import type { RecordReference } from './api.js';
import type { FieldType } from './field-types.js';

/** Limits of one page, link and answer set (docs/specs/pages.md §6, pages-agent-first.md). */
export const PAGE_LIMITS = {
  htmlBytes: 512 * 1024,
  /** What one record gives a page, as JSON. */
  dataBytes: 256 * 1024,
  /** Fields in one answer set, repeated names included. */
  answerFields: 256,
  /** The decoded names and values of one answer set. */
  answerBytes: 128 * 1024,
  /** The encoded request: percent-encoding triples most non-Latin text. */
  requestBytes: 512 * 1024,
  fields: 50,
  /** One file beside a page: a hosted answer cannot carry more than about 4.5 MB. */
  fileBytes: 4 * 1024 * 1024,
  /** All the files of one page. */
  filesBytes: 10 * 1024 * 1024,
  files: 50,
  /** Replacements in one save. */
  edits: 100,
  /** The most HTML an agent reads in one part, in characters. */
  sourcePart: 60_000,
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

/** What may sit beside a page, by extension. The name decides how it is served. */
export const PAGE_FILE_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
};
/** The media type a page's file is served with, or undefined when its name is not allowed. */
export function pageFileType(name: string): string | undefined {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(name)) return undefined;
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return name.includes('.') && Object.hasOwn(PAGE_FILE_TYPES, extension)
    ? PAGE_FILE_TYPES[extension]
    : undefined;
}

/** Postgres stores neither a NUL nor half of a surrogate pair, which is what `Surrogate` matches. */
export const isStorableText = (text: string) =>
  !text.includes('\0') && !/\p{Surrogate}/u.test(text);
const shortText = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(isStorableText, 'remove the NUL character or broken Unicode');

const html = z.string().min(1);
const revision = z.number().int().positive();
const version = z.number().int().positive();

const common = {
  title: shortText,
  /** The one object whose record fills the page, by API name. */
  object: z.string().min(1).max(200),
  /** Every field a visitor may see, by API name. Nothing else reaches the page. */
  fields: z.array(z.string().min(1).max(200)).max(PAGE_LIMITS.fields),
  /** Every file beside the page: the whole list, like `fields`. */
  files: z
    .array(
      z.strictObject({
        /** What the HTML calls it, such as `logo.png`. */
        name: z
          .string()
          .refine(
            (name) => pageFileType(name) !== undefined,
            `use a plain name such as logo.png, with no folder, ending in one of: ${Object.keys(PAGE_FILE_TYPES).join(', ')}`,
          ),
        /** The ID of a finished upload. */
        file: z.uuid(),
      }),
    )
    .max(PAGE_LIMITS.files)
    .refine((files) => new Set(files.map(({ name }) => name.toLowerCase())).size === files.length, {
      // Upper and lower case count as one: a folder on a Mac or Windows cannot hold both.
      message: 'two files have the same name',
    }),
  /** An uploaded HTML file to use as the whole document. */
  file: z.uuid(),
  /** The record to show in the preview. */
  record: z.uuid(),
  /** Also make the saved draft live on every link. */
  publish: z.boolean(),
};

export const createPageSchema = z
  .strictObject({
    title: common.title,
    /** The whole document. A page needs it, or `file`. */
    html: html.optional(),
    file: common.file.optional(),
    files: common.files.optional(),
    /** Without one, or with `null`, the page is the same for everyone. */
    object: common.object.nullable().optional(),
    fields: common.fields.optional(),
    record: common.record.optional(),
    publish: common.publish.optional(),
  })
  .refine((input) => (input.html === undefined) !== (input.file === undefined), {
    message: 'send html, or file with the ID of an uploaded HTML file',
  });
export type CreatePageInput = z.infer<typeof createPageSchema>;

export const pageEditSchema = z.strictObject({
  /** Text that occurs exactly once in the page's HTML. */
  oldText: z.string().min(1),
  newText: z.string(),
});
export type PageEdit = z.infer<typeof pageEditSchema>;

export const updatePageSchema = z
  .strictObject({
    /** The draft revision this change started from. */
    revision,
    title: common.title.optional(),
    /** The whole document. */
    html: html.optional(),
    file: common.file.optional(),
    files: common.files.optional(),
    /** Replacements, applied in order: all of them or none. */
    edits: z.array(pageEditSchema).min(1).max(PAGE_LIMITS.edits).optional(),
    /** `null` makes the page the same for everyone. */
    object: common.object.nullable().optional(),
    fields: common.fields.optional(),
    record: common.record.optional(),
    publish: common.publish.optional(),
  })
  .refine((input) => [input.html, input.edits, input.file].filter(Boolean).length < 2, {
    message: 'send only one of html, edits and file',
  });
export type UpdatePageInput = z.infer<typeof updatePageSchema>;

export const previewPageSchema = z.strictObject({
  record: common.record.optional(),
  /** A published version instead of the draft. */
  version: version.optional(),
});
export type PreviewPageInput = z.infer<typeof previewPageSchema>;

export const publishPageSchema = z.strictObject({ revision });
export const pageVersionSchema = z.strictObject({ version });
export const sharePageSchema = z.strictObject({
  /** The record the link shows. Needed when the page has an object. */
  record: common.record.optional(),
  existing: z
    .boolean()
    .optional()
    .describe('Only return a link that is open now. Never makes one or publishes the page.'),
});
export type SharePageInput = z.infer<typeof sharePageSchema>;

/** `draft`: never published. `unpublished`: published before, and paused. */
export type PageState = 'draft' | 'published' | 'unpublished';

/** Something that can be put back until `restoreBy`. */
export type PageDeletion = { deletedAt: string; deletedBy: Actor; restoreBy: string };

/** A file the page loads by name. */
export type PageFile = { name: string; file: string; bytes: number; sha256: string };

/** What fills a page. */
export type PageFields = {
  /** The object whose record fills it, or null when it is the same for everyone. */
  object: string | null;
  /** The fields a visitor may see. */
  fields: string[];
  /** Fields whose name in `window.retainer.data` is not their API name, as they were renamed since. */
  dataNames?: Record<string, string>;
};

export type PageSummary = PageFields & {
  id: string;
  title: string;
  /** The draft's files. */
  files: PageFile[];
  state: PageState;
  /** The draft's revision; send it back to save or publish. */
  revision: number;
  /** The version every link shows, or null before the first publish. */
  version: number | null;
  /** The draft is newer than what links show. */
  unpublishedChanges: boolean;
  /** Links that have not been stopped. */
  linkCount: number;
  /** Answers received, without deleted ones. */
  submissionCount: number;
  createdBy: Actor;
  updatedBy: Actor;
  createdAt: string;
  updatedAt: string;
  deleted?: PageDeletion;
  /** When listing the pages for one record: its open link, or null when it is not shared. */
  link?: PageLink | null;
};

export type PageVersion = {
  version: number;
  title: string;
  /** The object whose record fills it, or null when it is the same for everyone. */
  object: string | null;
  /** The draft revision it was published from. */
  revision: number;
  publishedBy: Actor;
  publishedAt: string;
};

export type PageSource = PageFields & {
  title: string;
  files: PageFile[];
  /** The document, or the part of it asked for. */
  html: string;
  /** Where this part starts, and where the next one does: null at the end. In characters. */
  offset: number;
  nextOffset: number | null;
  length: number;
  /** The draft revision, or the revision the version was published from. */
  revision: number;
  version: number | null;
};

export type PageDetail = PageSummary & {
  /** Newest first, at most 100; `versionCount` counts them all. */
  versions: PageVersion[];
  versionCount: number;
  /** Where a person sees and decides about it. */
  openInRetainer?: string;
  source?: PageSource;
};

/** What will not work once served, or changes for links already sent. */
export type PageWarnings = { warnings: string[] };

export type PagePreview = {
  /** Opens without signing in until `expiresAt`. Its form never saves answers. */
  url: string;
  expiresAt: string;
  revision: number;
  version: number | null;
  /** The record shown, or null when the page has no object or there is no record yet. */
  record: RecordReference | null;
  /** Exactly what a visitor would see in window.retainer.data. */
  data: Record<string, unknown>;
  /** Listed fields this record has no value for. They are absent from `data`. */
  empty: string[];
};

export type SavedPage = PageSummary &
  PageWarnings & {
    openInRetainer?: string;
    /** Null when the server has no address for Pages. */
    preview: PagePreview | null;
  };

export type PublishedPage = PageSummary &
  PageWarnings & {
    openInRetainer?: string;
    /** Links that now show this version. */
    linkCount: number;
  };

/**
 * A record a link was made for. `id` is the original; `record` is where it
 * lives now, after merges, or null when it was deleted or is not visible.
 */
export type PageRecord = { id: string; record: RecordReference | null };

/** `paused`: it opens again once its page is published and its record is back. `stopped` is final. */
export type PageLinkStatus = 'active' | 'paused' | 'stopped';

export type PageLink = {
  id: string;
  page: { id: string; title: string };
  /** The record it shows, or null for a page that is the same for everyone. */
  record: PageRecord | null;
  status: PageLinkStatus;
  createdBy: Actor;
  createdAt: string;
  /** When the last answer came through it, or null. Deleted answers do not count. */
  lastAnswerAt: string | null;
  stoppedAt: string | null;
  stoppedBy: Actor | null;
};

export type SharedPage = PageLink & {
  /** The visitor's address. It stays the same for this page and record. */
  url: string;
  /** What it shows now. It follows the record. */
  data: Record<string, unknown>;
  empty: string[];
  /** The draft is newer than what this link shows. */
  unpublishedChanges: boolean;
};

export type PageAnswer = { name: string; value: string };

export type PageSubmission = {
  id: string;
  page: { id: string; title: string };
  /** The version the visitor saw. */
  version: number;
  link: { id: string };
  /** The record the link shows. Whoever answered is not verified. */
  record: PageRecord | null;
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
  /** What the page's fields held when the answers arrived. */
  data: Record<string, unknown>;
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
