export type PageTab = 'page' | 'submissions';

/** The address of the Pages screens. What is shown lives here, so a link opens the same thing. */
export type PagesSearch = {
  /** Answers in place of the page, or of the list of pages. */
  tab?: PageTab;
  /** The record the page is shown for. */
  record?: string;
  /** An earlier version, in place of the latest draft. */
  version?: number;
  /** The answers open in the dialog. */
  submission?: string;
  /** Only answers to links made for this record. */
  about?: string;
  /** Deleted pages, or deleted answers. */
  deleted?: true;
};

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

export function validatePagesSearch(raw: Record<string, unknown>): PagesSearch {
  const version = Number(raw.version);
  const record = text(raw.record);
  const submission = text(raw.submission);
  const about = text(raw.about);
  return {
    ...(raw.tab === 'submissions' ? { tab: raw.tab } : {}),
    ...(record ? { record } : {}),
    ...(Number.isInteger(version) && version > 0 ? { version } : {}),
    ...(submission ? { submission } : {}),
    ...(about ? { about } : {}),
    ...(raw.deleted === true || raw.deleted === 'true' ? { deleted: true as const } : {}),
  };
}
