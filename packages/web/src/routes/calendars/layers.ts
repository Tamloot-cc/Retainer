import type { Session } from '@retainer/shared';
import { useState } from 'react';

export const calendarLayer = (id: string) => `calendar:${id}`;
export const objectLayer = (name: string) => `object:${name}`;

function preferenceKey(session: Session) {
  return `retainer:calendar-layers:v1:${JSON.stringify([session.workspace.id, session.actor.type, session.actor.id])}`;
}

function readHidden(key: string): Set<string> | undefined {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(stored)) return new Set(stored.filter((value) => typeof value === 'string'));
  } catch {
    // Storage is optional.
  }
  return undefined;
}

export function useHiddenLayers(session: Session) {
  const key = preferenceKey(session);
  const load = () => ({ key, hidden: readHidden(key) ?? new Set<string>(), saved: true });
  const [stored, setStored] = useState(load);
  const current = stored.key === key ? stored : load();
  if (current !== stored) setStored(current);
  const { hidden } = current;
  function toggle(layer: string) {
    // Preserve unrelated changes made in another tab since this one opened.
    const next = new Set((current.saved ? readHidden(key) : undefined) ?? hidden);
    if (hidden.has(layer)) next.delete(layer);
    else next.add(layer);
    try {
      localStorage.setItem(key, JSON.stringify([...next]));
      setStored({ key, hidden: next, saved: true });
    } catch {
      // The choice still works until the page is closed.
      setStored({ key, hidden: next, saved: false });
    }
  }
  return { hidden, toggle };
}
