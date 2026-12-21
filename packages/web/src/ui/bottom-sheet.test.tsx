import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { renderLocalized as render } from '../test-render.js';
import { BottomSheet } from './bottom-sheet.js';
import { Button } from './index.js';

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Planning</Button>
      {open ? (
        <BottomSheet
          title="Planning"
          description="Meeting details"
          onClose={() => setOpen(false)}
          footer={<Button>Open</Button>}
        >
          <p>Tue, Dec 8</p>
        </BottomSheet>
      ) : null}
    </>
  );
}

describe('BottomSheet', () => {
  it('is a named modal dialog with its footer action', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Planning' }));
    const dialog = await screen.findByRole('dialog', { name: 'Planning' });
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
    expect(screen.getByText('Meeting details').className).toContain('sr-only');
    expect(screen.getByRole('button', { name: 'Open' })).toBeTruthy();
    expect(dialog.className).toContain('max-h-[85dvh]');
    expect(dialog.className).toContain('motion-safe:');
  });

  it('closes on Escape and returns focus to the opener', async () => {
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Planning' });
    await userEvent.click(opener);
    await screen.findByRole('dialog');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it('closes from the close button and from a tap on the dimmed page', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Planning' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Planning' }));
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByTestId('bottom-sheet-overlay'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
