import type { AutomationItem } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { attentionLines } from './attention.js';

const item = (extra: Partial<AutomationItem> = {}): AutomationItem => ({
  ref: { kind: 'plan', id: '00000000-0000-4000-8000-000000000001' },
  name: 'Follow-up after a visit',
  description: null,
  recordLabel: null,
  start: { kind: 'schedule' },
  state: 'active',
  attention: [],
  exceptions: [],
  ...extra,
});
const job = (id: string, label: string, attention: AutomationItem['attention']) => ({
  ref: { kind: 'job' as const, id },
  recordLabel: label,
  attention,
});

describe('attentionLines', () => {
  it('names a reason no sampled job shows, and counts nothing it can’t see', () => {
    // The five newest are stuck; an older sixth job waits for an answer.
    const five = ['a', 'b', 'c', 'd', 'e'].map((id) => job(id, id, ['stuck']));
    const lines = attentionLines(
      item({
        attention: ['question', 'stuck'],
        exceptions: five,
        counts: { active: 9, attention: 6 },
      }),
    );
    expect(lines).toEqual([
      expect.objectContaining({ kind: 'jobs', reason: 'stuck', total: null }),
      { kind: 'jobs', reason: 'question', jobs: [], total: null },
    ]);
    // Without counts, five rows may be only the newest five.
    const [cut] = attentionLines(item({ attention: ['stuck'], exceptions: five }));
    expect(cut).toMatchObject({ kind: 'jobs', reason: 'stuck', total: null });
    const [whole] = attentionLines(item({ attention: ['stuck'], exceptions: five.slice(0, 4) }));
    expect(whole).toMatchObject({ kind: 'jobs', reason: 'stuck', total: 4 });
  });

  it('puts the review first, then the plan’s own problem, then its jobs by reason', () => {
    const lines = attentionLines(
      item({
        attention: ['review', 'failure_pause', 'stuck', 'external_action'],
        reviews: [{ kind: 'job', draftId: '00000000-0000-4000-8000-000000000002' }],
        exceptions: [
          job('a', 'Omar Haddad', ['stuck']),
          job('b', 'Noa Cohen', ['external_action']),
          job('c', 'Eli Peretz', ['stuck']),
        ],
        counts: { active: 4, attention: 3 },
      }),
    );
    expect(lines.map((line) => line.kind)).toEqual(['review', 'plan', 'jobs', 'jobs']);
    expect(lines[2]).toEqual({
      kind: 'jobs',
      reason: 'stuck',
      jobs: [
        { ref: { kind: 'job', id: 'a' }, label: 'Omar Haddad' },
        { ref: { kind: 'job', id: 'c' }, label: 'Eli Peretz' },
      ],
      total: 2,
    });
  });

  it('counts every job when the list is cut short and all share one reason, else says “others”', () => {
    const five = ['a', 'b', 'c', 'd', 'e'].map((id) => job(id, id, ['stuck']));
    const [stuck] = attentionLines(
      item({ attention: ['stuck'], exceptions: five, counts: { active: 20, attention: 12 } }),
    );
    expect(stuck).toMatchObject({ kind: 'jobs', reason: 'stuck', total: 12 });
    const [mixed] = attentionLines(
      item({
        attention: ['stuck', 'question'],
        exceptions: [...five.slice(0, 4), job('q', 'q', ['question'])],
        counts: { active: 20, attention: 12 },
      }),
    );
    expect(mixed).toMatchObject({ kind: 'jobs', reason: 'stuck', total: null });
  });

  it('treats a job or a question in the list as its own exception', () => {
    expect(
      attentionLines(
        item({
          ref: { kind: 'job', id: 'j' },
          recordLabel: 'Dana Levi',
          attention: ['missed_start'],
        }),
      ),
    ).toEqual([
      {
        kind: 'jobs',
        reason: 'missed_start',
        jobs: [{ ref: { kind: 'job', id: 'j' }, label: 'Dana Levi' }],
        total: 1,
      },
    ]);
  });

  it('gives a voice agent its follow-ups and leaves other reasons as they are', () => {
    const lines = attentionLines(
      item({
        ref: { kind: 'voice_agent', id: 'v' },
        state: 'unassigned',
        attention: ['follow_up', 'assignment'],
        followUps: [
          {
            planId: 'p',
            name: 'Send visit summary',
            goal: null,
            line: null,
            member: null,
            accounts: [],
            state: 'paused',
            lastJobOutcome: null,
            attention: ['failure_pause'],
          },
          {
            planId: 'quiet',
            name: 'Fine',
            goal: null,
            line: null,
            member: null,
            accounts: [],
            state: 'active',
            lastJobOutcome: null,
            attention: [],
          },
        ],
      }),
    );
    expect(lines.map((line) => line.kind)).toEqual(['follow_up', 'other']);
    expect(lines[1]).toEqual({ kind: 'other', reason: 'assignment' });
  });

  it('leaves out a setup its review already covers', () => {
    const setup = {
      requestId: '00000000-0000-4000-8000-000000000003',
      revision: '00000000-0000-4000-8000-000000000004',
      title: 'Referral intake',
      target: null,
      next: 'review',
      statusPath: '/x',
      createdAt: '2026-12-18T00:00:00Z',
    };
    const review = { kind: 'job' as const, draftId: '00000000-0000-4000-8000-000000000005' };
    expect(
      attentionLines(item({ reviews: [review], setupRequests: [{ ...setup, step: 'job' }] })).map(
        (line) => line.kind,
      ),
    ).toEqual(['review']);
    expect(
      attentionLines(item({ setupRequests: [{ ...setup, step: 'activate' }] })).map(
        (line) => line.kind,
      ),
    ).toEqual(['setup']);
  });
});
