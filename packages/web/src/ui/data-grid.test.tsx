import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { renderLocalized as render } from '../test-render.js';
import { EditableCell } from './data-grid.js';
import { Popover } from './popover.js';
import { PropertyEditor } from './property.js';

/** A cell whose editor closes itself on save or cancel, as `InlineEditor` does. */
function Cell({ onSave = vi.fn(), onOutside = vi.fn() }) {
  return (
    <>
      <button type="button">Another cell</button>
      <EditableCell
        label="Stage of Acme"
        editor={(close) => (
          <PropertyEditor
            onSave={() => {
              onSave();
              close();
            }}
            onCancel={close}
            onOutside={() => {
              onOutside();
              close();
            }}
          >
            <input aria-label="Stage" defaultValue="Ready" />
          </PropertyEditor>
        )}
      >
        Ready
      </EditableCell>
    </>
  );
}

describe('EditableCell', () => {
  it('opens from the cell value without opening its row', async () => {
    const onOpenRow = vi.fn();
    const onSave = vi.fn();
    render(
      // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: mirrors the grid row click shortcut.
      <div onClick={onOpenRow}>
        <Cell onSave={onSave} />
      </div>,
    );
    await userEvent.click(screen.getByText('Ready', { exact: true }));
    expect(screen.getByRole('textbox', { name: 'Stage' })).toBe(document.activeElement);
    expect(onOpenRow).not.toHaveBeenCalled();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: 'Stage' })).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('preserves an open cell editor while choosing a workspace View', async () => {
    const onOutside = vi.fn();
    render(
      <>
        <button type="button" data-view-level-control="" aria-label="Account: Dana">
          View
        </button>
        <button type="button" data-view-level-control="" aria-label="Leave Agent view">
          Back
        </button>
        <button type="button" data-view-level-control="">
          Switch to Standard
        </button>
        <Cell onOutside={onOutside} />
      </>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Edit \u2068Stage of Acme\u2069' }));
    await userEvent.clear(screen.getByRole('textbox', { name: 'Stage' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Stage' }), 'Draft');
    await userEvent.click(screen.getByRole('button', { name: 'Account: Dana' }));
    await userEvent.click(screen.getByRole('button', { name: 'Leave Agent view' }));
    await userEvent.click(screen.getByRole('button', { name: 'Switch to Standard' }));
    expect(onOutside).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Stage' })).toHaveProperty('value', 'Draft');
    await userEvent.click(screen.getByRole('button', { name: 'Another cell' }));
    expect(onOutside).toHaveBeenCalledOnce();
  });

  it('lets the editor decide what a click outside means', async () => {
    const onOutside = vi.fn();
    render(<Cell onOutside={onOutside} />);
    await userEvent.click(screen.getByRole('button', { name: 'Edit \u2068Stage of Acme\u2069' }));
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Stage' }));
    await userEvent.click(screen.getByRole('button', { name: 'Another cell' }));
    expect(onOutside).toHaveBeenCalledOnce();
    expect(screen.queryByRole('textbox', { name: 'Stage' })).toBeNull();
  });
  it('leaves a menu open that was opened as the editor closed', async () => {
    let finish = () => {};
    render(
      <>
        <Popover label="Add a filter" trigger={<button type="button">Filter</button>}>
          <input aria-label="Filter by" />
        </Popover>
        <EditableCell
          label="Stage of Acme"
          editor={(close) => {
            finish = close;
            return (
              <PropertyEditor onSave={close} onCancel={close} onOutside={close}>
                <input aria-label="Stage" />
              </PropertyEditor>
            );
          }}
        >
          Ready
        </EditableCell>
      </>,
    );
    await userEvent.click(screen.getByText('Ready', { exact: true }));
    // The save finishes, and the next click lands before focus goes back.
    act(() => finish());
    act(() => screen.getByRole('button', { name: 'Filter' }).click());
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.getByRole('textbox', { name: 'Filter by' })).toBe(document.activeElement);
  });

  it('gives focus back to the pencil when nothing else took it', async () => {
    render(<Cell />);
    await userEvent.click(screen.getByText('Ready', { exact: true }));
    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Edit \u2068Stage of Acme\u2069' }),
      ),
    );
  });

  it('closes on the pencil without reopening, and drops the draft on Escape', async () => {
    const onOutside = vi.fn(),
      onSave = vi.fn();
    render(<Cell onOutside={onOutside} onSave={onSave} />);
    const pencil = screen.getByRole('button', { name: 'Edit \u2068Stage of Acme\u2069' });
    await userEvent.click(pencil);
    await userEvent.click(pencil);
    expect(onOutside).toHaveBeenCalledOnce();
    expect(screen.queryByRole('textbox', { name: 'Stage' })).toBeNull();
    await userEvent.click(pencil);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: 'Stage' })).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
    expect(onOutside).toHaveBeenCalledOnce();
  });
});
