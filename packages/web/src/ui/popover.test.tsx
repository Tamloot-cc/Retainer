import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { renderLocalized as render } from '../test-render.js';
import { Dialog } from './index.js';
import { Popover } from './popover.js';

/** Radix returns focus in a timeout after the panel closes. */
const settle = () => new Promise((done) => setTimeout(done, 20));

function Two() {
  return (
    <>
      <Popover label="First" trigger={<button type="button">First menu</button>}>
        <button type="button">In the first</button>
      </Popover>
      <Popover label="Second" trigger={<button type="button">Second menu</button>}>
        <button type="button">In the second</button>
      </Popover>
    </>
  );
}

it('leaves focus in what was opened right after it closed', async () => {
  render(<Two />);
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'First menu' }));
  await screen.findByRole('dialog', { name: 'First' });
  // All in one go, before Radix's timeout, as when the machine is slow.
  fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: 'First' })).toBeNull();
  const second = screen.getByRole('button', { name: 'Second menu' });
  second.focus();
  fireEvent.click(second);
  await settle();
  expect(screen.getByRole('dialog', { name: 'Second' })).toBeTruthy();
  expect(document.activeElement?.textContent).toBe('In the second');
});

it('returns focus to its button on Escape, inside a dialog too', async () => {
  const user = userEvent.setup();
  const { unmount } = render(<Two />);
  await user.click(screen.getByRole('button', { name: 'First menu' }));
  await user.keyboard('{Escape}');
  await waitFor(() => expect(document.activeElement?.textContent).toBe('First menu'));
  unmount();
  render(
    <Dialog open title="Settings" onOpenChange={() => {}}>
      <Two />
    </Dialog>,
  );
  await user.click(screen.getByRole('button', { name: 'First menu' }));
  await user.keyboard('{Escape}');
  await waitFor(() => expect(document.activeElement?.textContent).toBe('First menu'));
});
