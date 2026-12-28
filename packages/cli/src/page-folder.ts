import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { RetainerClient } from '@retainer/sdk';
import type { PageDetail, SavedPage } from '@retainer/shared';

/** What `page.json` holds beside `index.html`. A new page has only a title, and what fills it. */
type PageFile = {
  id?: string;
  revision?: number;
  title?: string;
  object?: string | null;
  fields?: string[];
};

export class PageFolderError extends Error {}

const pageFile = (dir: string) => join(dir, 'page.json');
const htmlFile = (dir: string) => join(dir, 'index.html');

async function optional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function readPageFile(dir: string): Promise<PageFile | undefined> {
  const source = await optional(pageFile(dir));
  if (source === undefined) return undefined;
  let page: unknown;
  try {
    page = JSON.parse(source);
  } catch {
    // Reported below, with the same fix.
  }
  if (typeof page !== 'object' || page === null || Array.isArray(page))
    throw new PageFolderError(`${pageFile(dir)} is not a JSON object.`);
  return page as PageFile;
}

/** Replaced whole, so an interrupted write never leaves half a file. */
async function write(path: string, content: string) {
  await writeFile(`${path}.tmp`, content);
  await rename(`${path}.tmp`, path);
}

type Synced = Pick<PageDetail, 'id' | 'revision' | 'title' | 'object' | 'fields'>;

/** Keeps keys this version of the CLI does not know. */
const writePageFile = (dir: string, before: PageFile | undefined, page: Synced) =>
  write(
    pageFile(dir),
    `${JSON.stringify(
      {
        ...before,
        id: page.id,
        revision: page.revision,
        title: page.title,
        object: page.object,
        fields: page.fields,
      },
      null,
      2,
    )}\n`,
  );

/** Writes a page's draft, or an earlier version to push again, into a folder. */
export async function pullPage(
  api: RetainerClient,
  id: string,
  target: string | undefined,
  options: { version?: number | undefined; force?: boolean | undefined },
) {
  const page = await api.page(id, {
    source: true,
    ...(options.version === undefined ? {} : { version: options.version }),
  });
  const { source } = page;
  if (!source) throw new Error('The server sent no source.');
  const dir = resolve(target ?? page.id);
  const before = await readPageFile(dir);
  const html = await optional(htmlFile(dir));
  if (!options.force) {
    if (before?.id !== undefined && before.id !== page.id)
      throw new PageFolderError(
        `${dir} holds another page (${before.id}). Choose another folder, or add --force.`,
      );
    if (html !== undefined && html !== source.html)
      throw new PageFolderError(
        `${htmlFile(dir)} is different from the page in Retainer. Pull into another folder to compare, or add --force to replace it.`,
      );
    const changed = (['title', 'object', 'fields'] as const).filter(
      (key) =>
        before?.[key] !== undefined && JSON.stringify(before[key]) !== JSON.stringify(source[key]),
    );
    if (changed.length)
      throw new PageFolderError(
        `${pageFile(dir)} has other values for ${changed.join(' and ')} than the page in Retainer. Pull into another folder to compare, or add --force to replace it.`,
      );
  }
  await mkdir(dir, { recursive: true });
  await write(htmlFile(dir), source.html);
  // The draft's revision, so pushing an earlier version replaces the draft with it.
  await writePageFile(dir, before, { ...source, id: page.id, revision: page.revision });
  const { source: _source, ...rest } = page;
  return { ...rest, dir };
}

/** Saves a folder as the page's draft. The first push makes the page and writes its ID back. */
export async function pushPage(
  api: RetainerClient,
  target: string | undefined,
  options: { record?: string | undefined; publish?: boolean | undefined },
) {
  const dir = resolve(target ?? '.');
  const html = await optional(htmlFile(dir));
  if (html === undefined) throw new PageFolderError(`There is no index.html in ${dir}.`);
  const file = await readPageFile(dir);
  if (!file?.title)
    throw new PageFolderError(
      `${pageFile(dir)} needs a title, such as {"title": "Treatment plan", "object": "person", "fields": ["name"]}. Leave object and fields out when the page is the same for everyone.`,
    );
  const { id, revision, title, object, fields } = file;
  const input = {
    title,
    html,
    ...(options.record === undefined ? {} : { record: options.record }),
    ...(options.publish ? { publish: true } : {}),
  };
  let saved: SavedPage;
  if (id === undefined) {
    const filled = {
      ...(object === undefined ? {} : { object }),
      ...(fields ? { fields } : {}),
    };
    // The same folder and content give the same key, so a push whose answer was lost makes one page.
    const key = createHash('sha256')
      .update(JSON.stringify([dir, input, filled]))
      .digest('hex');
    saved = await api.createPage({ ...input, ...filled }, key);
  } else {
    if (typeof revision !== 'number')
      throw new PageFolderError(`${pageFile(dir)} has an id but no revision. Pull the page again.`);
    saved = await api.updatePage(id, {
      ...input,
      revision,
      ...(object === undefined ? {} : { object }),
      ...(fields ? { fields } : {}),
    });
  }
  await writePageFile(dir, file, saved);
  return { ...saved, dir };
}
