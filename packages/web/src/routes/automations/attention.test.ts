import type { AutomationItem } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { attentionLines } from './attention.js';

const item = (extra: Partial<AutomationItem> = {}): AutomationItem => ({
  ref: { kind: 'plan', id: '00000000-0000-4000-8000-000000000001' },
  name: 'Follow-up after a visit',
  usage: { phone: false, agent: false, llm: false },
  description: null,
  recordLabel: null,
  start: { kind: 'schedule' },
  state: 'active',
  attention: [],
  attentionCounts: {},
  activeVersionId: null,
  actions: {
    retry: { ok: false, code: 'not_available' },
    stop: { ok: false, code: 'not_available' },
  },
  exceptions: [],
  ...extra,
});
const job = (id: string, label: string, attention: AutomationItem['attention']) => ({
  ref: { kind: 'job' as const, id },
  recordLabel: label,
  attention,
});

describe('attentionLines', () => {
  it('counts all 30 failing jobs and five waiting answers even when only the newest five are sampled', () => {
    const five = ['a', 'b', 'c', 'd', 'e'].map((id) => job(id, id, ['failing']));
    const lines = attentionLines(
      item({
        attention: ['question', 'failing'],
        attentionCounts: { failing: 30, question: 5 },
        exceptions: five,
        counts: { active: 40, attention: 35 },
      }),
    );
    expect(lines).toEqual([
      expect.objectContaining({ kind: 'jobs', reason: 'failing', total: 30 }),
      { kind: 'jobs', reason: 'question', jobs: [], total: 5 },
    ]);
  });

  it('puts the review first, then the plan’s own problem, then its jobs by reason', () => {
    const lines = attentionLines(
      item({
        attention: ['review', 'failure_pause', 'failing', 'external_action'],
        attentionCounts: { failing: 2, external_action: 1 },
        reviews: [{ kind: 'job', draftId: '00000000-0000-4000-8000-000000000002' }],
        exceptions: [
          job('a', 'Omar Haddad', ['failing']),
          job('b', 'Noa Cohen', ['external_action']),
          job('c', 'Eli Peretz', ['failing']),
        ],
        counts: { active: 4, attention: 3 },
      }),
    );
    expect(lines.map((line) => line.kind)).toEqual(['review', 'plan', 'jobs', 'jobs']);
    expect(lines[2]).toEqual({
      kind: 'jobs',
      reason: 'failing',
      jobs: [
        { ref: { kind: 'job', id: 'a' }, label: 'Omar Haddad' },
        { ref: { kind: 'job', id: 'c' }, label: 'Eli Peretz' },
      ],
      total: 2,
    });
  });

  it('treats a job or a question in the list as its own exception', () => {
    expect(
      attentionLines(
        item({
          ref: { kind: 'job', id: 'j' },
          recordLabel: 'Dana Levi',
          attention: ['missed_start'],
          attentionCounts: { missed_start: 1 },
        }),
      ),
    ).toEqual([
      {
        kind: 'jobs',
        reason: 'missed_start',
        jobs: [
          {
            ref: { kind: 'job', id: 'j' },
            label: 'Dana Levi',
            jobId: 'j',
            retry: { ok: false, code: 'not_available' },
          },
        ],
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
            usage: { phone: false, agent: false, llm: false },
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
            usage: { phone: false, agent: false, llm: false },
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
