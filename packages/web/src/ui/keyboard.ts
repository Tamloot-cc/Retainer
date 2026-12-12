import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { MODIFIER } from './view-level.js';

export const SUBMIT_SHORTCUT = `${MODIFIER}Enter`;
export const SAVE_SHORTCUT = `${MODIFIER}S`;
export const SEARCH_SHORTCUT = `${MODIFIER}K`;
export const SIDEBAR_SHORTCUT = `${MODIFIER}\\`;
export const HELP_SHORTCUT = '?';
export const DISMISS_SHORTCUT = 'Esc';

const layerSelector =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [data-shortcut-layer], dialog[open]';

export function hasShortcutLayer(except = '') {
  return Array.from(document.querySelectorAll(layerSelector)).some(
    (layer) =>
      (!except || !layer.matches(except)) && !layer.closest('[hidden], [data-state="closed"]'),
  );
}

export function composing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229;
}

export function matchesModifier(event: KeyboardEvent, key: string, allowRepeat = false) {
  return (
    !event.defaultPrevented &&
    (allowRepeat || !event.repeat) &&
    !composing(event) &&
    event.metaKey !== event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === key.toLowerCase()
  );
}

export function isPageKey(event: KeyboardEvent) {
  return (
    !event.defaultPrevented &&
    !composing(event) &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    (!event.shiftKey || event.key === HELP_SHORTCUT) &&
    !(
      event.target instanceof HTMLElement &&
      (event.target.isContentEditable ||
        event.target.closest(
          'input, textarea, select, [role="textbox"], [role="combobox"], [role="listbox"], [role="slider"], [role="spinbutton"]',
        ))
    )
  );
}

/** Use the same submitter and native validation as a click. A portaled control
 * can bubble through a form in React, even though it belongs to another layer. */
export function submitOnShortcut(
  event: ReactKeyboardEvent<HTMLFormElement | HTMLTextAreaElement>,
  key = 'Enter',
  alternateKey?: string,
) {
  if (
    event.defaultPrevented ||
    !(
      matchesModifier(event.nativeEvent, key, true) ||
      (alternateKey && matchesModifier(event.nativeEvent, alternateKey, true))
    )
  )
    return;
  const control = event.currentTarget;
  const form = control instanceof HTMLFormElement ? control : control.form;
  if (
    !form ||
    !(event.target instanceof HTMLElement) ||
    !form.contains(event.target) ||
    event.target.closest('select, [role="combobox"], [role="listbox"], [aria-expanded="true"]') ||
    (event.target instanceof HTMLInputElement &&
      ['file', 'range', 'color', 'date', 'datetime-local', 'time'].includes(event.target.type))
  )
    return;
  const submitter = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (event.target.closest('button, a, [role="button"]') && event.target !== submitter) return;
  // An active Save editor owns the chord even while its action is disabled.
  if (!submitter) return;
  event.preventDefault();
  if (!submitter.disabled && !event.repeat) form.requestSubmit(submitter);
}
