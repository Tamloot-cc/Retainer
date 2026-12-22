import type { Session } from '@retainer/shared';
import { useState } from 'react';

export const calendarLayer = (id: string) => `calendar:${id}`;
export const objectLayer = (name: string) => `object:${name}`;

function preferenceKey(session: Session) {
  return `retainer:calendar-layers:v1:${JSON.stringify([session.workspace.id, session.actor.type, session.actor.id])}`;
}

function readHidden(key: string): Set<string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(stored)) return new Set(stored.filter((value) => typeof value === 'string'));
  } catch {
    // Storage is optional.
  }
  return new Set();
}

export function useHiddenLayers(session: Session) {
  const key = preferenceKey(session);
  const [stored, setStored] = useState(() => ({ key, hidden: readHidden(key) }));
  const current = stored.key === key ? stored : { key, hidden: readHidden(key) };
  if (current !== stored) setStored(current);
  const { hidden } = current;
  function toggle(layer: string) {
    const next = new Set(hidden);
    if (next.has(layer)) next.delete(layer);
    else next.add(layer);
    setStored({ key, hidden: next });
    try {
      localStorage.setItem(key, JSON.stringify([...next]));
    } catch {
      // The choice still works until the page is closed.
    }
  }
  return { hidden, toggle };
}
