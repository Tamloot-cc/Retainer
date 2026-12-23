export type PageTab = 'content' | 'preview' | 'links' | 'submissions';
const TABS: readonly PageTab[] = ['content', 'preview', 'links', 'submissions'];

/** The address of the Pages screens. Filters live here, so a link opens the same answers. */
export type PagesSearch = {
  tab?: PageTab;
  /** The answers open in the dialog. */
  submission?: string;
  /** Answer filters: one version, one link, the record links were made for. */
  version?: number;
  link?: string;
  about?: string;
  /** Deleted pages, or deleted answers on the Submissions tab. */
  deleted?: true;
};

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

export function validatePagesSearch(raw: Record<string, unknown>): PagesSearch {
  const tab = TABS.find((name) => name === raw.tab);
  const version = Number(raw.version);
  const submission = text(raw.submission);
  const link = text(raw.link);
  const about = text(raw.about);
  return {
    ...(tab ? { tab } : {}),
    ...(submission ? { submission } : {}),
    ...(Number.isInteger(version) && version > 0 ? { version } : {}),
    ...(link ? { link } : {}),
    ...(about ? { about } : {}),
    ...(raw.deleted === true || raw.deleted === 'true' ? { deleted: true as const } : {}),
  };
}
