import { describe, expect, it } from 'vitest';
import type { ChatMessage } from './model.js';
import { toolCards } from './tool-results.js';

const result = (tool: string, output: unknown) => ({
  type: 'dynamic-tool',
  toolName: tool,
  toolCallId: tool,
  state: 'output-available',
  output,
});

describe('chat tool-result cards', () => {
  it('uses successful prepared build results from the assistant and skips refusals', () => {
    const message = {
      id: 'assistant',
      role: 'assistant',
      parts: [
        result('prepare_build', {
          ok: false,
          feature: 'view',
          problems: [{ message: 'Unknown field' }],
        }),
        result('prepare_build', {
          ok: true,
          feature: 'dashboard',
          draftId: 'draft-1',
          title: 'Dashboard',
        }),
        result('prepare_build', {
          ok: true,
          feature: 'view',
          draftId: 'draft-2',
          title: 'Pipeline',
        }),
        result('prepare_build', {
          ok: true,
          feature: 'routine',
          draftId: 'draft-3',
          title: 'Follow up',
        }),
        result('aggregate_records', {
          ok: true,
          feature: 'view',
          draftId: 'draft-4',
          title: 'Ignore',
        }),
      ],
    } as ChatMessage;
    expect(toolCards(message)).toEqual([
      { type: 'build', feature: 'dashboard', draftId: 'draft-1', title: 'Dashboard' },
      { type: 'build', feature: 'view', draftId: 'draft-2', title: 'Pipeline' },
      { type: 'build', feature: 'routine', draftId: 'draft-3', title: 'Follow up' },
    ]);
  });

  it('takes only an approved version and its explicit target records from the run tool result', () => {
    const action = {
      routineId: 'routine-1',
      versionId: 'version-2',
      versionNumber: 2,
      actionId: 'action-1',
      name: 'Follow up',
      summary: 'Read the current stage.',
      expiresAt: '2026-11-30T00:00:00.000Z',
      records: [{ id: 'record-1', label: 'Acme' }],
    };
    const message = {
      id: 'assistant',
      role: 'assistant',
      parts: [
        result('prepare_routine_run', { ...action, records: [] }),
        result('prepare_routine_run', action),
      ],
    } as ChatMessage;
    expect(toolCards(message)).toEqual([{ type: 'run', action }]);
  });
});
