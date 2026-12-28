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
          feature: 'voice_agent',
          draftId: 'draft-3',
          title: 'Follow up',
        }),
        result('prepare_automation', { requestId: '01900000-0000-7000-8000-000000000000' }),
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
      {
        type: 'build',
        feature: 'voice_agent',
        draftId: 'draft-3',
        title: 'Follow up',
      },
      { type: 'automation', draftId: '01900000-0000-7000-8000-000000000000' },
    ]);
  });

  it('links once to each page an answer saved, by its latest title', () => {
    const saved = (id: string, title: string) => result('save_page', { id, title });
    const message = {
      id: 'assistant',
      role: 'assistant',
      parts: [
        saved('a', 'Draft'),
        saved('b', 'Other'),
        saved('a', 'Plan'),
        result('save_page', {}),
      ],
    } as ChatMessage;
    expect(toolCards(message)).toEqual([
      { type: 'page', draftId: 'b', title: 'Other' },
      { type: 'page', draftId: 'a', title: 'Plan' },
    ]);
  });
});
