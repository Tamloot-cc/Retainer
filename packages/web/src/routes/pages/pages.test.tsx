import type {
  PageDetail,
  PageLink,
  PageSummary,
  SchemaDescription,
  Session,
  SharedPage,
} from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { router } from '../extensions/test-router.js';
import { LinkActions } from './links.js';
import { PagesPage } from './pages.js';
import { PreviewFrame } from './preview.js';
import { validatePagesSearch } from './search.js';
import { ShareButton } from './share.js';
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

describe('the address', () => {
  it('drops search values it does not know', () => {
    expect(
      validatePagesSearch({ tab: 'other', version: '-1', submission: 4, deleted: 'false' }),
    ).toEqual({});
    expect(
      validatePagesSearch({
        tab: 'submissions',
        version: '2',
        record: 'dana',
        chat: 'chat',
        deleted: true,
      }),
    ).toEqual({ tab: 'submissions', version: 2, record: 'dana', chat: 'chat', deleted: true });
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
    expect(screen.queryByRole('button', { name: 'New page' })).toBeNull();
  });

  it('says who has each page, and marks only what is not up to date', async () => {
    const page = {
      title: 'Plan',
      state: 'published',
      unpublishedChanges: false,
      updatedAt: new Date().toISOString(),
    };
    vi.spyOn(api, 'pages').mockResolvedValue({
      items: [
        { ...page, id: 'a', object: 'patient', linkCount: 12, submissionCount: 3 },
        { ...page, id: 'b', object: null, linkCount: 1, submissionCount: 0 },
        { ...page, id: 'c', object: null, linkCount: 0, submissionCount: 0, state: 'draft' },
      ] as unknown as PageSummary[],
      nextCursor: null,
    });
    show(<PagesPage />);
    const rows = (await screen.findAllByRole('link', { name: /Plan/ })).map(
      (row) => row.textContent,
    );
    expect(rows[0]).toContain('patient·Shared with 12·3 answers');
    expect(rows[1]).toContain('Everyone·Shared');
    expect(rows[2]).toContain('Everyone·Not shared yet');
    expect(rows.map((row) => /Draft|Published/.exec(row ?? '')?.[0])).toEqual([
      undefined,
      undefined,
      'Draft',
    ]);
  });

  it('names the missing server setting to an admin', async () => {
    vi.spyOn(api, 'pages').mockResolvedValue({ items: [], nextCursor: null });
    show(<PagesPage />, { pagesAvailable: false, scopes: ['read', 'write', 'admin'] });
    expect(await screen.findByText('RETAINER_PAGES_ORIGIN')).toBeTruthy();
  });
});

describe('Preview', () => {
  it('believes only its own frame', async () => {
    show(<PreviewFrame url="about:blank" title="Survey" />);
    const frame = screen.getByTitle('Survey') as HTMLIFrameElement;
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

describe('a link', () => {
  const link = {
    id: 'link',
    page: { id: 'page', title: 'Survey' },
    record: { id: 'dana', record: null },
    status: 'active',
  } as PageLink;

  it('copies the address of its own record, and asks before it stops for good', async () => {
    const share = vi
      .spyOn(api, 'sharePage')
      .mockResolvedValue({ ...link, url: 'https://pages.test/p/1' } as SharedPage);
    const stop = vi.spyOn(api, 'stopPageLink').mockResolvedValue({ ...link, status: 'stopped' });
    show(<LinkActions link={link} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() =>
      expect(share).toHaveBeenCalledWith('page', { record: 'dana', existing: true }),
    );
    fireEvent.keyDown(screen.getByRole('button', { name: 'Link actions' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop sharing' }));
    expect(stop).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Stop link' }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith('link'));
  });

  it('offers a reader nothing', () => {
    show(<LinkActions link={link} />, { scopes: ['read'] });
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('Share', () => {
  const page = { id: 'page', state: 'published', version: 1, versions: [{ version: 1 }] };
  const button = () => fireEvent.click(screen.getByRole('button', { name: 'Share' }));

  it('asks for whom before it copies a link to a record', async () => {
    const share = vi.spyOn(api, 'sharePage');
    show(
      <ShareButton
        page={
          {
            ...page,
            object: null,
            versions: [{ version: 1, object: 'patient' }],
          } as unknown as PageDetail
        }
      />,
    );
    button();
    // The live version needs someone, though the draft shows nobody.
    expect(await screen.findByRole('dialog', { name: 'Who is it for?' })).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Copy link' }).disabled).toBe(
      true,
    );
    expect(share).not.toHaveBeenCalled();
  });

  it('copies the one link of a page for everyone at once', async () => {
    const share = vi.spyOn(api, 'sharePage').mockRejectedValue(new Error('offline'));
    show(
      <ShareButton
        page={{ ...page, versions: [{ version: 1, object: null }] } as unknown as PageDetail}
      />,
    );
    button();
    await waitFor(() => expect(share).toHaveBeenCalledWith('page', {}));
  });
});

describe('Answers', () => {
  it('does not say nothing was deleted when a filter may hide it', async () => {
    vi.spyOn(api, 'pageSubmissions').mockResolvedValue({ items: [], nextCursor: null });
    router.search = { deleted: true, about: 'dana' };
    show(<Submissions page={{ id: 'page', versions: [] } as unknown as PageDetail} />);
    await screen.findByText('No matching answers');
    expect(screen.queryByText('No deleted answers')).toBeNull();
  });
});
