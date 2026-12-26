import type { WhatsAppChat } from '@retainer/shared';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useSteadyChats, validateWhatsAppSearch } from './state.js';

const chat = (id: string, minute: number, name = id): WhatsAppChat => ({
  id,
  number: '+12025550123',
  contact: { phone: null, name },
  records: [],
  lastMessage: null,
  lastMessageAt: new Date(Date.UTC(2026, 11, 20, 10, minute)).toISOString(),
  unsavedMessages: 0,
});
const [a, b, c] = [chat('a', 30), chat('b', 20), chat('c', 10)];

function list(live: WhatsAppChat[], using = false) {
  const hook = renderHook((props) => useSteadyChats(props.live, props.using), {
    initialProps: { live, using },
  });
  return {
    show: (next: WhatsAppChat[], nowUsing: boolean) =>
      hook.rerender({ live: next, using: nowUsing }),
    accept: () => act(() => hook.result.current.accept()),
    get ids() {
      return hook.result.current.chats.map(({ id }) => id).join('');
    },
    get waiting() {
      return hook.result.current.waiting;
    },
    hook,
  };
}

describe('the order of chats', () => {
  it('follows the newest message while nobody is on the list', () => {
    const rows = list([a, b, c]);
    rows.show([chat('c', 40), a, b], false);
    expect(rows.ids).toBe('cab');
    expect(rows.waiting).toBe(0);
  });

  it('holds each row while someone is on it, updates it, and counts what waits', () => {
    const rows = list([a, b, c]);
    rows.show([a, b, c], true);
    rows.show([chat('n', 50), chat('c', 40, 'renamed'), a, b], true);
    expect(rows.ids).toBe('abc');
    expect(rows.hook.result.current.chats[2]?.contact.name).toBe('renamed');
    expect(rows.waiting).toBe(2);
    rows.accept();
    expect(rows.ids).toBe('ncab');
    expect(rows.waiting).toBe(0);
  });

  it('moves the rows once the person leaves', () => {
    const rows = list([a, b], true);
    rows.show([chat('b', 40), a], true);
    expect(rows.ids).toBe('ab');
    rows.show([chat('b', 40), a], false);
    expect(rows.ids).toBe('ba');
  });

  it('does not count a new message in the first chat, which moves nothing', () => {
    const rows = list([a, b], true);
    rows.show([chat('a', 45), b], true);
    expect(rows.waiting).toBe(0);
  });

  it('adds older chats below while held, and keeps rows a new chat pushed out of the page', () => {
    const rows = list([a, b], true);
    rows.show([a, b, c], true);
    expect(rows.ids).toBe('abc');
    rows.show([chat('n', 50), a, b], true);
    expect(rows.ids).toBe('abc');
    expect(rows.waiting).toBe(1);
  });

  it('shows the first chat at once, even with the pointer there', () => {
    const rows = list([], true);
    rows.show([a], true);
    expect(rows.ids).toBe('a');
  });
});

it('reads only what the page knows from its address', () => {
  expect(
    validateWhatsAppSearch({ q: 'dana', object: 'patient', unmatched: true, number: 7, x: 'y' }),
  ).toEqual({ q: 'dana', unmatched: true });
  expect(validateWhatsAppSearch({ object: 'patient', number: '+12025550123' })).toEqual({
    object: 'patient',
    number: '+12025550123',
  });
});
