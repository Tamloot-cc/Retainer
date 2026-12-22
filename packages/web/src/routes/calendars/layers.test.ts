import type { Session } from '@retainer/shared';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { calendarLayer, objectLayer, useHiddenLayers } from './layers.js';

const session = (workspace: string, person: string): Session => ({
  workspace: { id: workspace, name: workspace, slug: workspace },
  actor: { type: 'user', id: person },
  scopes: ['read'],
  person: true,
});

beforeEach(() => localStorage.clear());

it('defaults to shown, remembers hidden layers and isolates preferences by person and workspace', () => {
  const first = session('workspace-a', 'anna');
  const { result, rerender, unmount } = renderHook(useHiddenLayers, { initialProps: first });
  expect(result.current.hidden.size).toBe(0);
  act(() => result.current.toggle(objectLayer('appointment')));
  act(() => result.current.toggle(calendarLayer('calendar')));
  rerender(session('workspace-b', 'anna'));
  expect(result.current.hidden.size).toBe(0);
  rerender(session('workspace-a', 'eli'));
  expect(result.current.hidden.size).toBe(0);
  unmount();
  const reopened = renderHook(useHiddenLayers, { initialProps: first });
  expect(reopened.result.current.hidden).toEqual(
    new Set([objectLayer('appointment'), calendarLayer('calendar')]),
  );
  act(() => reopened.result.current.toggle(objectLayer('appointment')));
  expect(reopened.result.current.hidden).toEqual(new Set([calendarLayer('calendar')]));
});

it('preserves changes made in another tab before applying a layer choice', () => {
  const person = session('workspace-a', 'anna');
  const first = renderHook(useHiddenLayers, { initialProps: person });
  const second = renderHook(useHiddenLayers, { initialProps: person });
  act(() => first.result.current.toggle(objectLayer('appointment')));
  act(() => second.result.current.toggle(calendarLayer('calendar')));
  const reopened = renderHook(useHiddenLayers, { initialProps: person });
  expect(reopened.result.current.hidden).toEqual(
    new Set([objectLayer('appointment'), calendarLayer('calendar')]),
  );
  act(() => first.result.current.toggle(objectLayer('appointment')));
  expect(first.result.current.hidden).toEqual(new Set([calendarLayer('calendar')]));
});
