import {
  EXAMPLE_PAGE_PARAMETERS,
  type PageDetail,
  type PageParameter,
  type SchemaDescription,
  type Session,
} from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { router } from '../extensions/test-router.js';
import { CreateLinkDialog } from './links.js';
import { PagesPage } from './pages.js';
import { ParameterEditor, parametersOf, rowsOf } from './parameters.js';
import { EMPTY_PERSONAL, jsonObject, missingInput, personalization } from './personalize.js';
import { PreviewFrame } from './preview.js';
import { validatePagesSearch } from './search.js';
import { InvalidJson } from './shared.js';
import { Submissions } from './submissions.js';

vi.mock('@tanstack/react-router', async (original) =>
  (await import('../extensions/test-router.js')).mockRouter(original),
);

function show(children: ReactNode, session: { pagesAvailable?: boolean; scopes?: string[] } = {}) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext.Provider
        value={{
          session: {
            actor: { type: 'user', id: 'dana', name: 'Dana' },
            scopes: ['read', 'write'],
            workspace: { id: 'workspace' },
            pagesAvailable: true,
            ...session,
          } as unknown as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        {children}
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  router.reset();
});

describe('what the forms send', () => {
  it('keeps parameters through an edit', () => {
    expect(parametersOf(rowsOf(EXAMPLE_PAGE_PARAMETERS))).toEqual(EXAMPLE_PAGE_PARAMETERS);
  });

  it('sends typed inputs, leaves empty ones out and reads an unticked box as no', () => {
    const parameters: PageParameter[] = [
      { key: 'age', label: 'Age', type: 'number' },
      { key: 'note', label: 'Note', type: 'text' },
      { key: 'first', label: 'First visit', type: 'boolean', required: true },
    ];
    const filled = { ...EMPTY_PERSONAL, inputs: { age: '41.5', note: '' }, context: ['visit'] };
    expect(missingInput(parameters, filled)).toBe(false);
    expect(personalization(parameters, filled)).toEqual({
      inputs: { age: 41.5, first: false },
      context: ['visit'],
    });
  });

  it('names the recipient once', () => {
    const personal = { ...EMPTY_PERSONAL, recipient: 'dana' };
    expect(personalization([], personal)).toEqual({ recipient: 'dana' });
    expect(personalization(EXAMPLE_PAGE_PARAMETERS, personal)).toEqual({});
    expect(missingInput(EXAMPLE_PAGE_PARAMETERS, personal)).toBe(true);
  });

  it('takes one JSON object or nothing', () => {
    expect(jsonObject(' ')).toBeUndefined();
    expect(jsonObject('{"a":1}')).toEqual({ a: 1 });
    for (const bad of ['[1]', 'null', '{']) expect(() => jsonObject(bad)).toThrow(InvalidJson);
  });

  it('drops search values it does not know', () => {
    expect(
      validatePagesSearch({ tab: 'other', version: '-1', submission: 4, deleted: 'false' }),
    ).toEqual({});
    expect(
      validatePagesSearch({ tab: 'links', version: '2', about: 'dana', deleted: true }),
    ).toEqual({ tab: 'links', version: 2, about: 'dana', deleted: true });
  });
});

describe('Pages list', () => {
  it('shows an error, never an empty list, when loading fails', async () => {
    vi.spyOn(api, 'pages').mockRejectedValue(new Error('offline'));
    show(<PagesPage />);
    await screen.findByText('Couldn’t load pages');
    expect(screen.queryByText('No pages yet')).toBeNull();
  });

  it('explains a server without a Pages address, and hides writing from a reader', async () => {
    vi.spyOn(api, 'pages').mockResolvedValue({ items: [], nextCursor: null });
    show(<PagesPage />, { pagesAvailable: false, scopes: ['read'] });
    await screen.findByText('No pages yet');
    expect(screen.getByText(/Pages isn’t set up yet/)).toBeTruthy();
    // Only an admin is told which setting is missing.
    expect(screen.queryByText('RETAINER_PAGES_ORIGIN')).toBeNull();
    expect(screen.queryByRole('link', { name: 'New page' })).toBeNull();
  });

  it('names the missing server setting to an admin', async () => {
    vi.spyOn(api, 'pages').mockResolvedValue({ items: [], nextCursor: null });
    show(<PagesPage />, { pagesAvailable: false, scopes: ['read', 'write', 'admin'] });
    expect(await screen.findByText('RETAINER_PAGES_ORIGIN')).toBeTruthy();
  });
});

describe('Preview', () => {
  it('believes only its own frame', async () => {
    show(
      <PreviewFrame
        preview={{
          url: 'about:blank',
          data: {},
          expiresAt: '2027-01-01T10:00:00Z',
          revision: 1,
          version: null,
          warnings: [],
        }}
      />,
    );
    const frame = screen.getByTitle('Page preview') as HTMLIFrameElement;
    const data = {
      type: 'retainer:page-preview',
      ok: true,
      answers: [{ name: 'topic', value: '<b>knee</b>' }, 'junk'],
    };
    fireEvent(window, new MessageEvent('message', { data, source: window }));
    expect(screen.queryByText('topic')).toBeNull();
    fireEvent(window, new MessageEvent('message', { data, source: frame.contentWindow }));
    expect(await screen.findByText('<b>knee</b>')).toBeTruthy();
    expect(screen.getAllByRole('definition')).toHaveLength(1);
  });
});

describe('Create link', () => {
  it('repeats a lost request with the same key, and never offers a public link that would fail', async () => {
    const page = { id: 'page', title: 'Survey', revision: 1 } as PageDetail;
    const source = vi
      .spyOn(api, 'page')
      .mockResolvedValue({ ...page, source: { html: '', parameters: [] } } as never);
    vi.spyOn(api, 'previewPage').mockResolvedValue({
      url: 'https://pages.test/preview/1',
      data: {},
      expiresAt: '2027-01-01T10:00:00Z',
      revision: 1,
      version: 1,
      warnings: [],
    });
    const create = vi
      .spyOn(api, 'createPageLink')
      .mockRejectedValueOnce(new Error('lost'))
      .mockResolvedValueOnce({ url: 'https://pages.test/p/1' } as never);
    show(<CreateLinkDialog page={page} version={1} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check link' }));
    await screen.findByText('Nothing personal: every visitor sees the same page.');
    expect(create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Create link' })).toHaveProperty('disabled', false),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create link' }));
    expect(await screen.findByDisplayValue('https://pages.test/p/1')).toBeTruthy();
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
    expect(create.mock.calls[0]?.[1]).toMatchObject({ version: 1, reviewed: {} });
    expect(source).toHaveBeenCalledWith('page', expect.objectContaining({ version: 1 }));
  });
});

describe('Answers', () => {
  it('filters by a link beyond the first page of them', async () => {
    const link = (id: string) => ({ id, label: `Desk ${id}`, mode: 'public', recipient: null });
    vi.spyOn(api, 'pageSubmissions').mockResolvedValue({ items: [], nextCursor: null });
    vi.spyOn(api, 'pageLinks')
      .mockResolvedValueOnce({ items: [link('new')], nextCursor: 'more' } as never)
      .mockResolvedValueOnce({ items: [link('old')], nextCursor: null } as never);
    show(<Submissions page={{ id: 'page', versions: [] } as unknown as PageDetail} />);
    await screen.findByRole('option', { name: 'Desk new' });
    expect(screen.queryByRole('option', { name: 'Desk old' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show more links' }));
    await screen.findByRole('option', { name: 'Desk old' });
  });

  it('does not say nothing was deleted when a filter may hide it', async () => {
    vi.spyOn(api, 'pageSubmissions').mockResolvedValue({ items: [], nextCursor: null });
    vi.spyOn(api, 'pageLinks').mockResolvedValue({ items: [], nextCursor: null });
    router.search = { deleted: true, version: '2' };
    show(<Submissions page={{ id: 'page', versions: [] } as unknown as PageDetail} />);
    await screen.findByText('No matching answers');
    expect(screen.queryByText('No deleted answers')).toBeNull();
  });
});

it('refuses two fields of one record with the same name in the page', () => {
  const [row] = rowsOf([{ key: 'who', label: 'Who', type: 'record', object: 'person' }]);
  if (!row) throw new Error('no row');
  const fields = [
    { id: '1', name: 'name', field: 'name' },
    { id: '2', name: 'name ', field: 'email' },
  ];
  show(<ParameterEditor rows={[{ ...row, fields }]} onChange={() => {}} />);
  expect(screen.getByText('Give each field its own name in the page.')).toBeTruthy();
  for (const input of screen.getAllByPlaceholderText('Name in the page'))
    expect((input as HTMLInputElement).validity.customError).toBe(true);
});
