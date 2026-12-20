import { type KeyboardEvent as ReactKeyboardEvent, useContext, useEffect } from 'react';
import { DeveloperContext, MODIFIER, nextViewLevel } from './view-level.js';

export const SUBMIT_SHORTCUT = `${MODIFIER}Enter`;
export const SAVE_SHORTCUT = `${MODIFIER}S`;
export const SAVE_OR_SUBMIT_SHORTCUT = `${SAVE_SHORTCUT} or ${SUBMIT_SHORTCUT}`;
export const SEARCH_SHORTCUT = `${MODIFIER}K`;
export const SIDEBAR_SHORTCUT = `${MODIFIER}\\`;
export const HELP_SHORTCUT = '?';
export const DISMISS_SHORTCUT = 'Esc';

/** Surfaces that own the keyboard while they are open. */
export const SHORTCUT_LAYER =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [data-shortcut-layer], dialog[open]';

export function hasShortcutLayer(except = '') {
  return Array.from(document.querySelectorAll(SHORTCUT_LAYER)).some(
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

/** Editors own the keyboard while open, including the presentation-only View shortcut. */
export function useEditorViewShortcut() {
  const view = useContext(DeveloperContext);
  return (event: ReactKeyboardEvent<HTMLElement>) => {
    if (!matchesModifier(event.nativeEvent, '.')) return;
    event.preventDefault();
    view.set(nextViewLevel(view.level));
  };
}

export function isPageKey(event: KeyboardEvent) {
  return (
    !event.defaultPrevented &&
    !composing(event) &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    (!event.shiftKey || event.key === HELP_SHORTCUT || event.key === '/') &&
    !(
      event.target instanceof HTMLElement &&
      (event.target.isContentEditable ||
        event.target.closest(
          'input, textarea, select, [role="textbox"], [role="combobox"], [role="listbox"], [role="slider"], [role="spinbutton"]',
        ))
    )
  );
}

/** Single-key commands for the active screen. They pause while the person types
 * and while a dialog, menu or editor is open above the screen. */
export function usePageKeys(onKey: (event: KeyboardEvent) => void) {
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (isPageKey(event) && !hasShortcutLayer()) onKey(event);
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });
}

/** Where J or K moves in a list. With no current item, J starts at the top and K at the end. */
export function nextIndex(key: 'j' | 'k', current: number, length: number) {
  if (current < 0) return key === 'j' ? 0 : length - 1;
  return Math.max(0, Math.min(length - 1, current + (key === 'j' ? 1 : -1)));
}

/** Use the same submitter and native validation as a click. A portaled control
 * can bubble through a form in React, even though it belongs to another layer. */
export function submitOnShortcut(
  event: ReactKeyboardEvent<HTMLFormElement | HTMLTextAreaElement>,
  key = 'Enter',
  alternateKey?: string,
) {
  if (
    !matchesModifier(event.nativeEvent, key, true) &&
    !(alternateKey && matchesModifier(event.nativeEvent, alternateKey, true))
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
      ['file', 'range', 'color'].includes(event.target.type))
  )
    return;
  const submitter = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (event.target.closest('button, a, [role="button"]') && event.target !== submitter) return;
  // An active Save editor owns the chord even while its action is disabled.
  if (!submitter) return;
  event.preventDefault();
  if (!submitter.disabled && !event.repeat) form.requestSubmit(submitter);
}
