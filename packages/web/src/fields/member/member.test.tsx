import type { FieldView, MemberReferences, Session, WorkspaceMember } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { createUiI18n } from '../../locales/i18n.js';
import { renderLocalized } from '../../test-render.js';
import { FieldDisplay, FieldFilter, FieldPicker } from '../common.js';
import { memberText } from './member.js';

const field = (multiple = false): FieldView => ({
  name: 'assignee',
  label: 'Assignee',
  type: 'member',
  description: null,
  settings: multiple ? { multiple } : {},
  isNullable: true,
  isUnique: false,
  isFilterable: true,
  isSearchable: false,
  readOnly: false,
  owner: 'workspace',
  isProtected: false,
});
const people: WorkspaceMember[] = [
  { id: 'dana1', name: 'Dana Levi', status: 'active', email: 'dana@one.test' },
  { id: 'dana2', name: 'Dana Levi', status: 'active', email: 'dana@two.test' },
  { id: 'me1', name: 'Noam Reader', status: 'active', email: 'noam@one.test' },
  { id: 'omer', name: 'עומר כץ', status: 'active', email: 'omer@one.test' },
];
const gone: WorkspaceMember = { id: 'gone', name: 'Gil Gone', status: 'left' };
const members: MemberReferences = Object.fromEntries(
  [...people, gone].map(({ id, name, status }) => [id, { id, name, status }]),
);

function renderMember(node: ReactNode, locale: 'en' | 'he' = 'en') {
  vi.spyOn(api, 'workspaceMembers').mockImplementation(async (params) => ({
    members: params?.former ? [gone] : people,
    nextCursor: null,
  }));
  const session = {
    workspace: { id: 'w', name: 'W', slug: 'w' },
    actor: { type: 'user', id: 'me1', name: 'Noam Reader' },
    scopes: ['write'],
    person: true,
  } as Session;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderLocalized(
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider value={{ session, schema: { objects: [] } } as never}>
        {node}
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
    { locale },
  );
}
const optionNames = () => screen.getAllByRole('option').map((o) => o.textContent);
afterEach(() => vi.restoreAllMocks());

describe('showing members', () => {
  it('shows a name, and why someone can no longer be assigned', () => {
    const show = (value: unknown, names = members) =>
      renderLocalized(<FieldDisplay field={field()} value={value} members={names} />);
    show('dana1');
    expect(screen.getByText('Dana Levi').tagName).toBe('BDI');
    expect(show('gone').container.textContent).toContain('Gil Gone (left)');
    const off: MemberReferences = { x: { id: 'x', name: 'Dan', status: 'disabled' } };
    expect(show('x', off).container.textContent).toContain('Dan (no access)');
    // An ID is never shown, even when nothing names it.
    const unknown = show('5f0c');
    expect(unknown.container.textContent).toContain('Unknown member');
    expect(unknown.container.textContent).not.toContain('5f0c');
  });
  it('shows up to three avatars in a cell, then a count, and names them all', () => {
    const { container } = renderLocalized(
      <FieldDisplay
        compact
        field={field(true)}
        value={['dana1', 'dana2', 'me1', 'omer']}
        members={members}
      />,
    );
    expect(container.querySelectorAll('.record-initials')).toHaveLength(3);
    expect(container.textContent).toContain('+1');
    expect(container.querySelector('.sr-only')?.textContent).toContain('עומר כץ');
  });
  it('says it in Hebrew', () => {
    expect(memberText(gone, createUiI18n('he'))).toContain('Gil Gone');
    expect(memberText(gone, createUiI18n('he'))).not.toContain('(left)');
  });
});

describe('picking members', () => {
  it('lists Me, No one, then everyone else, with emails only for a shared name', async () => {
    renderMember(<FieldPicker field={field()} value={null} onChange={vi.fn()} />);
    await screen.findByRole('option', { name: 'Me' });
    const names = optionNames();
    expect(names).toEqual([
      'Me',
      'No one',
      'Dana Levidana@one.test',
      'Dana Levidana@two.test',
      'עומר כץ',
    ]);
  });
  it('finds people by email with the keyboard, and saves an ID rather than me', async () => {
    const onChange = vi.fn();
    renderMember(<FieldPicker field={field()} value={null} onChange={onChange} />);
    await screen.findByRole('option', { name: 'Me' });
    const search = screen.getByRole('combobox', { name: 'Assignee' });
    await userEvent.type(search, 'two.test{Enter}');
    expect(onChange).toHaveBeenLastCalledWith('dana2');
    await userEvent.clear(search);
    await userEvent.type(search, 'noam{Enter}');
    expect(onChange).toHaveBeenLastCalledWith('me1');
  });
  it('toggles several members and keeps one who left until taken off', async () => {
    const onChange = vi.fn();
    renderMember(
      <FieldPicker
        field={field(true)}
        value={['dana1', 'gone']}
        members={members}
        onChange={onChange}
      />,
    );
    await userEvent.click(await screen.findByRole('option', { name: 'עומר כץ' }));
    expect(onChange).toHaveBeenLastCalledWith(['dana1', 'gone', 'omer']);
    await userEvent.click(screen.getByRole('option', { name: /Gil Gone/ }));
    expect(onChange).toHaveBeenLastCalledWith(['dana1']);
    await userEvent.click(screen.getByRole('option', { name: 'No one' }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
  it('filters by me as me, and by people who left', async () => {
    const onChange = vi.fn();
    renderMember(
      <FieldFilter field={field()} operator="in" object="task" value={[]} onChange={onChange} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Assignee/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Me' }));
    expect(onChange).toHaveBeenLastCalledWith(['me']);
    await userEvent.click(await screen.findByRole('option', { name: 'Gil Gone (left)' }));
    expect(onChange).toHaveBeenLastCalledWith(['gone']);
    expect(api.workspaceMembers).toHaveBeenCalledWith(
      expect.objectContaining({ former: true, object: 'task' }),
      expect.anything(),
    );
  });
});
