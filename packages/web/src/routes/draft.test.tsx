import type { Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it } from 'vitest';
import { WorkspaceContext } from '../api/client.js';
import { clearDrafts, useDraft } from './draft.js';

it('clears only the sent revision across remounts and discards all drafts at sign-out', () => {
  const client = new QueryClient();
  const session = { workspace: { id: 'workspace' }, actor: { type: 'user', id: 'dana' } };
  function wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <WorkspaceContext.Provider
          value={{ session: session as Session, schema: { objects: [] } } as never}
        >
          {children}
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    );
  }
  const mount = (id: string) => renderHook(() => useDraft<string>('comment', id), { wrapper });
  const first = mount('first');
  act(() => first.result.current.write('same text'));
  const sent = first.result.current.draft;
  const lateClear = first.result.current.clear;
  first.unmount();

  const reopened = mount('first');
  const other = mount('second');
  expect(other.result.current.draft).toBeUndefined();
  expect(reopened.result.current.draft).toEqual(sent);
  act(() => reopened.result.current.write('same text'));
  const newer = reopened.result.current.draft;
  expect(newer?.revision).not.toBe(sent?.revision);
  act(() => lateClear(sent?.revision ?? ''));
  expect(reopened.result.current.draft).toEqual(newer);
  act(() => lateClear(newer?.revision ?? ''));
  expect(reopened.result.current.draft).toBeUndefined();

  act(() => other.result.current.write('private draft'));
  act(() => clearDrafts(client));
  expect(other.result.current.draft).toBeUndefined();
});
