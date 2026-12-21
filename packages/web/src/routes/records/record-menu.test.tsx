import type { ObjectView, PresentedRecord, SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { isolatedName, renderLocalized as render } from '../../test-render.js';
import { DeveloperContext } from '../../ui/view-level.js';
import { ReportContext } from '../state.js';
import { RecordRunButtons, useActionHost, useRecordMenu } from './actions.js';

vi.mock('@tanstack/react-router', async (original) => {
  const { mockRouter } = await import('../extensions/test-router.js');
  return {
    ...(await mockRouter(original)),
    useRouter: () => ({
      buildLocation: ({ to, params }: { to: string; params: { id: string } }) => ({
        publicHref: `/app${to.replace('$id', params.id)}`,
      }),
    }),
  };
});

afterEach(() => vi.restoreAllMocks());

const person = {
  nameSingular: 'person',
  labelSingular: 'Person',
  labelPlural: 'People',
  class: 'record',
  fields: [{ name: 'name', label: 'Name', type: 'text', settings: {} }],
} as unknown as ObjectView;
const records = ['a', 'b', 'c'].map(
  (id) => ({ id, object: 'person', label: `Person ${id}`, fields: {} }) as PresentedRecord,
);

/** A list like the table: rows with a link and an input, and checkbox selection. */
function List({ initial = [] as string[], selectable = true }) {
  const [selected, setSelected] = useState(initial);
  const renders = useRef(0);
  renders.current += 1;
  const actions = useActionHost({ openRecord: vi.fn() });
  const menu = useRecordMenu({
    object: person,
    lookup: (id) => records.find((r) => r.id === id),
    selection: selectable ? { ids: selected, select: setSelected } : undefined,
    fieldFor: (column) => person.fields.find((f) => f.name === column),
    host: actions.host,
  });
  return (
    <>
      <p>Outside</p>
      <table {...menu.handlers}>
        <tbody>
          {records.map((r) => (
            <tr key={r.id} data-row={r.id} data-selected={selected.includes(r.id) || undefined}>
              <td data-column="name">
                <a href={`/r/${r.id}`}>{r.label}</a>
                <input aria-label={`Edit ${r.label}`} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <output>{selected.join(',')}</output>
      <p data-testid="renders">{renders.current}</p>
      {menu.element}
      {actions.element}
    </>
  );
}

function mount(
  ui: React.ReactNode,
  { write = true, jobsAvailable = false, report = vi.fn() } = {},
) {
  render(
    <DeveloperContext.Provider value={{ level: 'off', set: () => {} }}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <WorkspaceContext.Provider
          value={{
            session: {
              actor: { type: 'user', id: 'u' },
              scopes: write ? ['read', 'write'] : ['read'],
              workspace: { id: 'w' },
              jobsAvailable,
            } as unknown as Session,
            schema: { objects: [person] } as unknown as SchemaDescription,
          }}
        >
          <ReportContext.Provider value={report}>{ui}</ReportContext.Provider>
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    </DeveloperContext.Provider>,
  );
  return report;
}
const link = (id: string) => screen.getByRole('link', { name: `Person ${id}` });
const items = () => screen.getAllByRole('menuitem').map((i) => i.textContent);

describe('record right-click menu', () => {
  it('opens on a row, at the pointer, with that record’s actions', async () => {
    vi.spyOn(api, 'extensionRecordButtons').mockResolvedValue({ buttons: [] });
    mount(<List />);
    fireEvent.contextMenu(link('a'), { clientX: 40, clientY: 60 });
    expect(await screen.findByRole('menu', { name: 'Actions for Person a' })).toBeTruthy();
    // The link is in a cell, so the cell's own actions come first.
    expect(items()).toEqual([
      `History of ${isolatedName('Name')}`,
      'Open',
      'Open in new tab',
      'Copy link',
      'Merge a duplicate…',
      'Delete…',
    ]);
    // A right-clicked unselected row becomes the selection.
    expect(screen.getByRole('status').textContent).toBe('a');
  });

  it('acts on every selected row when a selected one is right-clicked', async () => {
    vi.spyOn(api, 'extensionRecordButtons').mockResolvedValue({ buttons: [] });
    mount(<List initial={['a', 'b', 'c']} />);
    fireEvent.contextMenu(link('b'), { clientX: 40, clientY: 60 });
    expect(
      await screen.findByRole('menu', { name: `Actions for 3 ${isolatedName('People')}` }),
    ).toBeTruthy();
    expect(items()).toEqual([`Delete 3 ${isolatedName('People')}…`]);
    expect(screen.getByRole('status').textContent).toBe('a,b,c');
  });

  it('selects only an unselected row that is right-clicked', async () => {
    vi.spyOn(api, 'extensionRecordButtons').mockResolvedValue({ buttons: [] });
    mount(<List initial={['a', 'b']} />);
    fireEvent.contextMenu(link('c'), { clientX: 40, clientY: 60 });
    expect(await screen.findByRole('menu', { name: 'Actions for Person c' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('c');
  });

  it('opens from the keyboard on a focused link in a row', async () => {
    vi.spyOn(api, 'extensionRecordButtons').mockResolvedValue({ buttons: [] });
    mount(<List />);
    link('b').focus();
    // What Shift+F10 or the menu key fires: no pointer position.
    fireEvent.contextMenu(link('b'), { clientX: 0, clientY: 0 });
    expect(await screen.findByRole('menu', { name: 'Actions for Person b' })).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(link('b'));
  });

  it('leaves the browser’s menu outside a record and in an input', () => {
    mount(<List />);
    expect(fireEvent.contextMenu(screen.getByText('Outside'))).toBe(true);
    expect(fireEvent.contextMenu(screen.getByRole('textbox', { name: 'Edit Person a' }))).toBe(
      true,
    );
    expect(screen.queryByRole('menu')).toBeNull();
    // On a record the menu takes over: the event is cancelled.
    expect(fireEvent.contextMenu(link('a'))).toBe(false);
  });

  it('leaves out empty groups and their lines for a read-only person', async () => {
    mount(<List selectable={false} />, { write: false });
    fireEvent.contextMenu(screen.getAllByRole('cell')[0] as HTMLElement, {
      clientX: 10,
      clientY: 10,
    });
    expect(await screen.findByRole('menu')).toBeTruthy();
    // The cell's history, then the open actions; nothing that changes records.
    expect(items()).toEqual([
      `History of ${isolatedName('Name')}`,
      'Open',
      'Open in new tab',
      'Copy link',
    ]);
    expect(screen.getAllByRole('separator')).toHaveLength(1);
  });

  it('reports an extension run started from the menu after the menu has closed', async () => {
    const button = { installationId: 'i1', functionId: 'f1', label: 'Enrich now' };
    vi.spyOn(api, 'extensionRecordButtons').mockResolvedValue({ buttons: [button] } as never);
    const start = vi.spyOn(api, 'runExtensionRecordButton').mockResolvedValue({ id: 'run-1' });
    vi.spyOn(api, 'extensionRecordButtonRun').mockResolvedValue({
      status: 'succeeded',
      code: null,
    } as never);
    const report = mount(<List />);
    fireEvent.contextMenu(link('a'), { clientX: 40, clientY: 60 });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Enrich now' }));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(start).toHaveBeenCalledWith(button, 'a');
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
    const notices = render(
      <>
        {report.mock.calls.map(([message], index) => (
          <p key={String(index)}>{message}</p>
        ))}
      </>,
    );
    expect(Array.from(notices.container.querySelectorAll('p'), (p) => p.textContent)).toContain(
      'Started “Enrich now” on this record.',
    );
    expect(Array.from(notices.container.querySelectorAll('p'), (p) => p.textContent)).toContain(
      '“Enrich now” finished.',
    );
  });

  it('opens field history for a right-clicked cell', async () => {
    vi.spyOn(api, 'extensionRecordButtons').mockResolvedValue({ buttons: [] });
    const history = vi.spyOn(api, 'assertions').mockResolvedValue({
      items: [],
      nextCursor: null,
    } as never);
    mount(<List />);
    fireEvent.contextMenu(screen.getAllByRole('cell')[0] as HTMLElement, {
      clientX: 10,
      clientY: 10,
    });
    await userEvent.click(
      await screen.findByRole('menuitem', { name: `History of ${isolatedName('Name')}` }),
    );
    expect(
      await screen.findByRole('dialog', { name: `History of ${isolatedName('Name')}` }),
    ).toBeTruthy();
    expect(history).toHaveBeenCalledWith('a', expect.objectContaining({ field: 'name' }));
  });

  it('opens and closes without re-rendering the list', async () => {
    vi.spyOn(api, 'extensionRecordButtons').mockResolvedValue({ buttons: [] });
    mount(<List initial={['a', 'b']} />);
    const before = screen.getByTestId('renders').textContent;
    // A selected row: the selection doesn't change, so the list has no reason to render.
    fireEvent.contextMenu(link('a'), { clientX: 40, clientY: 60 });
    expect(await screen.findByRole('menu')).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByTestId('renders').textContent).toBe(before);
  });

  it('says whether Copy link copied', async () => {
    vi.spyOn(api, 'extensionRecordButtons').mockResolvedValue({ buttons: [] });
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error('denied'))
      .mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const report = mount(<List />);
    // A failure stays until dismissed; success leaves on its own.
    for (const expected of [
      ['Couldn’t copy: the browser blocked the clipboard.', { error: true }],
      ['Copied.'],
    ]) {
      fireEvent.contextMenu(link('a'), { clientX: 40, clientY: 60 });
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy link' }));
      await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith(...expected));
    }
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('/app/r/a'));
  });
});

it('keeps the first record button visible and offers remaining actions without running them', async () => {
  const buttons = ['Enrich', 'Check company', 'בדיקת פרטים'].map((label, i) => ({
    label,
    functionId: String(i),
    installationId: 'i',
  }));
  vi.spyOn(api, 'extensionRecordButtons').mockResolvedValue({ buttons } as never);
  const start = vi.spyOn(api, 'runExtensionRecordButton').mockResolvedValue({ id: 'run' });
  vi.spyOn(api, 'extensionRecordButtonRun').mockResolvedValue({
    status: 'succeeded',
    code: null,
  } as never);
  const report = mount(<RecordRunButtons record={records[0] as PresentedRecord} />);
  expect(await screen.findByRole('button', { name: 'Enrich' })).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'More' }));
  expect(items()).toEqual(['Check company', 'בדיקת פרטים']);
  expect(start).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('menuitem', { name: 'בדיקת פרטים' }));
  expect(start).toHaveBeenCalledWith(buttons[2], 'a');
  await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
  const notices = render(
    <>
      {report.mock.calls.map(([message], index) => (
        <p key={String(index)}>{message}</p>
      ))}
    </>,
  );
  expect(Array.from(notices.container.querySelectorAll('p'), (p) => p.textContent)).toContain(
    '“בדיקת פרטים” finished.',
  );
});

it('keeps watching an extension run when a late Job moves its button into More', async () => {
  const buttons = ['Enrich', 'Check company'].map((label, i) => ({
    label,
    functionId: String(i),
    installationId: 'i',
  }));
  let resolveJobs: (data: Awaited<ReturnType<typeof api.jobRecordActions>>) => void = () => {};
  const jobs = new Promise<Awaited<ReturnType<typeof api.jobRecordActions>>>((resolve) => {
    resolveJobs = resolve;
  });
  let finishRun: (data: Awaited<ReturnType<typeof api.extensionRecordButtonRun>>) => void =
    () => {};
  const result = new Promise<Awaited<ReturnType<typeof api.extensionRecordButtonRun>>>(
    (resolve) => {
      finishRun = resolve;
    },
  );
  vi.spyOn(api, 'extensionRecordButtons').mockResolvedValue({ buttons });
  vi.spyOn(api, 'jobCapabilities').mockResolvedValue({
    objects: [{ id: 'people', name: 'person' }],
  } as never);
  vi.spyOn(api, 'jobRecordActions').mockReturnValue(jobs);
  const start = vi.spyOn(api, 'runExtensionRecordButton').mockResolvedValue({ id: 'run' });
  const status = vi.spyOn(api, 'extensionRecordButtonRun').mockReturnValue(result);
  const report = mount(<RecordRunButtons record={records[0] as PresentedRecord} />, {
    jobsAvailable: true,
  });

  const enrich = await screen.findByRole('button', { name: 'Enrich' });
  await userEvent.click(enrich);
  await vi.waitFor(() => expect(status).toHaveBeenCalled());
  expect(enrich.getAttribute('aria-busy')).toBe('true');
  resolveJobs({ items: [{ planId: 'job', versionId: 'v1', label: 'Follow up' }] } as never);
  expect(await screen.findByRole('button', { name: 'Follow up' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Enrich' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'More' }));
  expect(screen.getByRole('menuitem', { name: 'Enrich' }).getAttribute('aria-disabled')).toBe(
    'true',
  );
  expect(start).toHaveBeenCalledTimes(1);

  finishRun({ id: 'run', status: 'succeeded', code: null });
  await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
  const notices = render(
    <>
      {report.mock.calls.map(([message], index) => (
        <p key={String(index)}>{message}</p>
      ))}
    </>,
  );
  expect(Array.from(notices.container.querySelectorAll('p'), (p) => p.textContent)).toContain(
    '“Enrich” finished.',
  );
});
