import { expect, it } from 'vitest';
import type { Connection } from '../api/account.js';
import { groupByApp } from './connections.js';

const connection = (id: string, name: string, more: Partial<Connection> = {}): Connection => ({
  id,
  app: { name, uri: null },
  workspace: { id: 'w', slug: 'w', name: 'Work' },
  person: { id: 'p', name: 'Dana', email: 'dana@example.test' },
  scopes: ['read'],
  connectedAt: '2026-12-01T00:00:00.000Z',
  lastUsedAt: null,
  ...more,
});

it('groups by app, most recently used first, and keeps the CLI apart from an app of its name', () => {
  const groups = groupByApp([
    connection('old', 'Companion', { lastUsedAt: '2026-12-02T00:00:00.000Z' }),
    connection('impostor', 'Retainer CLI'),
    connection('cli', 'Retainer CLI on Mac', { workspace: null, cliMachineName: 'Mac' }),
    connection('new', 'Companion', { lastUsedAt: '2026-12-20T00:00:00.000Z' }),
  ]);
  expect(groups.map((g) => [g.key, g.connections.map((c) => c.id)])).toEqual([
    ['app:Companion', ['new', 'old']],
    ['app:Retainer CLI', ['impostor']],
    ['cli', ['cli']],
  ]);
});
