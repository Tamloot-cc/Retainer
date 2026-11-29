import type { RoutineDraft } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import {
  countText,
  draftState,
  matchingProposal,
  parseRoutineFence,
  previewAge,
  proposeBody,
} from './routine-draft.js';

const SOURCE = '5f0c2a1e-0000-4000-8000-000000000001';
const PREVIEW = 'a41e2a1e-0000-4000-8000-000000000002';
const ROUTINE = 'b51e2a1e-0000-4000-8000-000000000003';
const fence = {
  source: SOURCE,
  preview: PREVIEW,
  name: 'Thank-you task for won deals',
  description: 'When a deal moves to Won, create a task for its owner.',
  summary: 'Creates one task for the owner.',
  report: { verdict: 'full', gaps: [] },
};
const json = (value: unknown) => JSON.stringify(value);
const finish = { id: 'finish', kind: 'end', label: 'Finish', next: [] };
const skip = { id: 'skip', kind: 'end', label: 'Skip the deal', next: [] };
const decision = {
  id: 'owner',
  kind: 'decision',
  label: 'Does the deal have an owner?',
  next: [
    { to: 'finish', label: 'Yes' },
    { to: 'skip', label: 'No' },
  ],
};

const proposal = (over: Partial<RoutineDraft['proposals'][number]> = {}) => ({
  routineId: ROUTINE,
  versionId: 'v1',
  number: 1,
  name: fence.name,
  description: fence.description,
  summary: fence.summary,
  report: { verdict: 'full' as const, gaps: [] },
  flow: null,
  state: 'proposed' as const,
  builtBy: { type: 'user' as const, id: 'dana' },
  byYou: true,
  createdAt: '2026-11-28T08:00:00Z',
  ...over,
});
const draft = (over: Partial<RoutineDraft> = {}): RoutineDraft => ({
  sourceId: SOURCE,
  manifest: {
    when: { kind: 'record', object: 'deal', on: ['updated'] },
    uses: { tools: [], model: false },
  },
  code: 'export async function main() {}',
  facts: [],
  ok: true,
  problems: [],
  count: { kind: 'record', value: 3 },
  preview: null,
  proposals: [],
  ...over,
});

describe('a routine fence', () => {
  it('parses branching steps and sends them with the proposal', () => {
    const parsed = parseRoutineFence(json({ ...fence, flow: [decision, skip, finish] }));
    expect(parsed.flow).toEqual([decision, finish, skip]);
    expect(proposeBody(parsed)).toEqual({
      ...proposeBody(parseRoutineFence(json(fence))),
      flow: [decision, finish, skip],
    });
  });

  it.each([
    ['missing', undefined],
    ['empty', []],
    ['too many steps', Array.from({ length: 13 }, (_, i) => ({ ...finish, id: `${i}` }))],
    ['unknown kind', [{ ...finish, kind: 'trigger' }]],
    ['duplicate id', [decision, finish, finish, skip]],
    ['blank label', [{ ...finish, label: ' ' }]],
    ['long label', [{ ...finish, label: 'x'.repeat(57) }]],
    [
      'unlabeled branch',
      [{ ...decision, next: [{ to: 'finish' }, decision.next[1]] }, finish, skip],
    ],
    ['missing target', [decision, finish, { ...skip, id: 'elsewhere' }]],
    ['unreachable step', [finish, skip]],
    ['cycle', [decision, finish, { ...skip, kind: 'read', next: [{ to: 'owner' }] }]],
  ])('omits a %s flow without breaking the fence', (_name, flow) => {
    expect(parseRoutineFence(json({ ...fence, flow }))).toEqual(parseRoutineFence(json(fence)));
  });

  it('parses into a propose body by source, never with code', () => {
    const parsed = parseRoutineFence(json(fence));
    expect(proposeBody(parsed)).toEqual({
      sourceId: SOURCE,
      name: fence.name,
      description: fence.description,
      summary: fence.summary,
      report: { verdict: 'full', gaps: [] },
    });
    expect(proposeBody(parseRoutineFence(json({ ...fence, routine: ROUTINE })))).toMatchObject({
      routineId: ROUTINE,
    });
    expect(parseRoutineFence(json({ ...fence, preview: null })).preview).toBeNull();
  });

  it('refuses unknown keys, missing keys and a not-possible verdict', () => {
    expect(() => parseRoutineFence(json({ ...fence, code: 'x' }))).toThrow(/should not: code/);
    expect(() => parseRoutineFence(json({ ...fence, facts: [] }))).toThrow(/should not/);
    const { preview: _preview, ...noPreview } = fence;
    expect(() => parseRoutineFence(json(noPreview))).toThrow(/which dry run/);
    const { summary: _summary, ...noSummary } = fence;
    expect(() => parseRoutineFence(json(noSummary))).toThrow(/needs a summary/);
    expect(() =>
      parseRoutineFence(json({ ...fence, report: { verdict: 'not_possible', gaps: [] } })),
    ).toThrow(/not possible/);
    expect(() => parseRoutineFence(json({ ...fence, source: 'nope' }))).toThrow(/checked source/);
    expect(() =>
      parseRoutineFence(
        json({
          ...fence,
          report: { verdict: 'partial', gaps: [{ part: 'x', reason: 'made_up', fix: 'y' }] },
        }),
      ),
    ).toThrow(/gaps/);
  });
});

describe('a reopened card', () => {
  const parsed = parseRoutineFence(json(fence));

  it('knows its own proposal, not one with other words, another person or routine', () => {
    expect(matchingProposal(parsed, [proposal()])).toBeTruthy();
    expect(matchingProposal(parsed, [proposal({ name: 'Another name' })])).toBeUndefined();
    expect(matchingProposal(parsed, [proposal({ byYou: false })])).toBeUndefined();
    expect(
      matchingProposal(parsed, [proposal({ report: { verdict: 'partial', gaps: [] } })]),
    ).toBeUndefined();
    // The chart is part of what was proposed: a redrawn or dropped chart is a new proposal.
    const charted = parseRoutineFence(json({ ...fence, flow: [decision, skip, finish] }));
    const stored = charted.flow ?? null;
    expect(matchingProposal(charted, [proposal({ flow: stored })])).toBeTruthy();
    // Stored JSON comes back with its keys in another order.
    const reordered =
      stored?.map(({ next, label, kind, id }) => ({ next, label, kind, id })) ?? null;
    expect(matchingProposal(charted, [proposal({ flow: reordered })])).toBeTruthy();
    expect(matchingProposal(charted, [proposal()])).toBeUndefined();
    expect(matchingProposal(parsed, [proposal({ flow: stored })])).toBeUndefined();
    const relabeled = stored?.map((step) => ({ ...step, label: `${step.label}!` })) ?? null;
    expect(matchingProposal(charted, [proposal({ flow: relabeled })])).toBeUndefined();
    // A new draft matches only a routine's first version.
    expect(matchingProposal(parsed, [proposal({ number: 2 })])).toBeUndefined();
    const edit = parseRoutineFence(json({ ...fence, routine: ROUTINE }));
    expect(matchingProposal(edit, [proposal({ number: 3 })])).toBeTruthy();
    expect(
      matchingProposal(edit, [
        proposal({ number: 3, routineId: 'c61e2a1e-0000-4000-8000-000000000004' }),
      ]),
    ).toBeUndefined();
  });

  it('tests the states in order: proposed, problems, unchecked, ready', () => {
    expect(
      draftState(parsed, draft({ proposals: [proposal({ state: 'approved' })] })),
    ).toMatchObject({
      kind: 'proposed',
      proposal: { state: 'approved' },
    });
    expect(
      draftState(
        parsed,
        draft({ problems: [{ part: 'manifest', code: 'tool_not_connected', message: 'x' }] }),
      ).kind,
    ).toBe('problems');
    expect(draftState(parsed, draft({ ok: false })).kind).toBe('unchecked');
    expect(draftState(parsed, draft()).kind).toBe('ready');
  });

  it('words the count by trigger', () => {
    expect(countText({ kind: 'record', value: 1 })).toMatch(/^1 change in the last 30 days/);
    expect(countText({ kind: 'schedule', value: 12 })).toMatch(/^12 records match now/);
    expect(countText({ kind: 'schedule_once', value: null })).toBe(
      'Runs once each time, without a record.',
    );
    expect(countText({ kind: 'manual', value: null })).toBeNull();
    expect(countText(null)).toBeNull();
  });
});

describe('a stored dry run', () => {
  const now = Date.parse('2026-11-28T12:00:00Z');
  const at = (days: number) => new Date(now - days * 86_400_000).toISOString();

  it('is cleared only once its newest run is past retention', () => {
    expect(previewAge([{ finishedAt: at(8) }, { finishedAt: at(6) }], now).cleared).toBe(false);
    expect(previewAge([{ finishedAt: at(9) }, { finishedAt: at(8) }], now).cleared).toBe(true);
    expect(previewAge([{ finishedAt: at(9) }, { finishedAt: null }], now)).toMatchObject({
      cleared: false,
      age: 0,
    });
    expect(previewAge([], now)).toMatchObject({ cleared: false, newest: undefined });
  });
});
