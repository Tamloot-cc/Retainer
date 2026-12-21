import { fireEvent, screen } from '@testing-library/react';
import { type FormEvent, type ReactNode, useState } from 'react';
import { createPortal } from 'react-dom';
import { expect, it, vi } from 'vitest';
import { renderLocalized as render } from '../test-render.js';
import { hasShortcutLayer, isPageKey, submitOnShortcut } from './keyboard.js';

function Form({
  onSubmit,
  children,
}: {
  onSubmit: (event: FormEvent) => void;
  children: ReactNode;
}) {
  const [locked, lock] = useState(false);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        lock(true);
        onSubmit(event);
      }}
      onKeyDown={(event) => submitOnShortcut(event, 's', 'Enter')}
    >
      {children}
      <button type="submit" disabled={locked}>
        Save
      </button>
    </form>
  );
}

it.each(['metaKey', 'ctrlKey'])(
  'submits with %s through native validation and blocks repeat submits',
  (modifier) => {
    const save = vi.fn();
    render(
      <Form onSubmit={save}>
        <textarea aria-label="Draft" required />
      </Form>,
    );
    const field = screen.getByRole('textbox');
    const chord = { key: 's', [modifier]: true };
    expect(fireEvent.keyDown(field, chord)).toBe(false);
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: 'A draft' } });
    expect(fireEvent.keyDown(field, { ...chord, repeat: true })).toBe(false);
    fireEvent.keyDown(field, { ...chord, isComposing: true });
    fireEvent.keyDown(field, { ...chord, keyCode: 229 });
    fireEvent.keyDown(field, { ...chord, altKey: true });
    fireEvent.keyDown(field, { ...chord, shiftKey: true });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(save).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { ...chord, key: 'Enter' });
    fireEvent.keyDown(field, chord);
    expect(save).toHaveBeenCalledOnce();
  },
);

it('leaves keys to portaled or native pickers and other button actions', () => {
  const save = vi.fn();
  render(
    <Form onSubmit={save}>
      <input aria-label="Draft" />
      <select aria-label="Choose">
        <option>A</option>
      </select>
      <button type="button">Cancel</button>
      {createPortal(<input aria-label="Portaled picker" />, document.body)}
    </Form>,
  );
  const chord = { key: 'Enter', ctrlKey: true };
  expect(fireEvent.keyDown(screen.getByRole('combobox'), chord)).toBe(true);
  expect(fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), chord)).toBe(true);
  expect(fireEvent.keyDown(screen.getByRole('textbox', { name: 'Portaled picker' }), chord)).toBe(
    true,
  );
  expect(save).not.toHaveBeenCalled();
});

it('pauses page keys during composition and in native inputs and recognizes active layers', () => {
  render(
    <>
      <textarea aria-label="Draft" />
      <div role="dialog" data-shortcut-sheet="" />
      <div role="menu" data-state="closed" />
    </>,
  );
  const accepted: boolean[] = [];
  const read = (event: KeyboardEvent) => accepted.push(isPageKey(event));
  document.addEventListener('keydown', read);
  try {
    fireEvent.keyDown(screen.getByRole('textbox'), { key: '?' });
    fireEvent.keyDown(document.body, { key: 'j', isComposing: true });
    fireEvent.keyDown(document.body, { key: 'j', keyCode: 229 });
    fireEvent.keyDown(document.body, { key: 'j', altKey: true });
    fireEvent.keyDown(document.body, { key: '?', shiftKey: true });
    fireEvent.keyDown(document.body, { key: '/', shiftKey: true });
  } finally {
    document.removeEventListener('keydown', read);
  }
  expect(accepted).toEqual([false, false, false, false, true, true]);
  expect(hasShortcutLayer()).toBe(true);
  expect(hasShortcutLayer('[data-shortcut-sheet]')).toBe(false);
});
