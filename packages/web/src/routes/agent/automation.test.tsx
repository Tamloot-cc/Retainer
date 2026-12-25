import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { renderLocalized as render } from '../../test-render.js';
import { EditChatToggle, useEditChat } from './automation.js';

function Page({ start, canStart }: { start: () => Promise<{ id: string }>; canStart: boolean }) {
  const chat = useEditChat(start);
  return (
    <>
      <EditChatToggle chat={chat} canStart={canStart} />
      <button type="button" onClick={chat.open}>
        Fix
      </button>
    </>
  );
}

const page = (start: () => Promise<{ id: string }>, canStart = true) => (
  <QueryClientProvider client={new QueryClient()}>
    <Page start={start} canStart={canStart} />
  </QueryClientProvider>
);

it('can close an open chat after it can no longer be started, and not reopen it', async () => {
  const start = vi.fn(async () => ({ id: 'chat' }));
  const { rerender } = render(page(start));
  const toggle = () => screen.queryByRole('button', { name: 'Edit with agent' });
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  await act(async () => fireEvent.click(toggle() as HTMLElement));
  await vi.waitFor(() => expect(toggle()?.getAttribute('aria-expanded')).toBe('true'));

  rerender(page(start, false));
  // Asking for the chat while it is open leaves it alone.
  fireEvent.click(screen.getByRole('button', { name: 'Fix' }));
  expect(start).toHaveBeenCalledTimes(1);
  fireEvent.click(toggle() as HTMLElement);
  expect(toggle()).toBeNull();
});
