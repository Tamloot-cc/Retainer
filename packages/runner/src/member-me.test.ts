import { expect, it } from 'vitest';
import { checkJobPlan, type JobSdkDescription } from './job.js';
import { memberMePositions } from './member-me.js';

const field = (key: string, many: boolean) => ({
  key,
  type: 'member' as const,
  nullable: true,
  required: false,
  acceptsNull: !many,
  many,
});
const description: JobSdkDescription = {
  input: { type: 'object', properties: {}, additionalProperties: false },
  objects: [
    {
      schema: {
        name: 'task',
        isEvent: false,
        fields: [field('assignee', false), field('reviewers', true)],
      },
      query: true,
      patch: true,
    },
  ],
  members: true,
  model: false,
  tools: [],
};
const plan = (
  body: string,
) => `export async function main({ retainer }: JobContext): Promise<JobReport> {
  ${body}
  return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false };
}`;
const check = (body: string, input = description) =>
  checkJobPlan(plan(body), input, AbortSignal.timeout(20_000));

it('finds me as a member value or condition, and nothing else', () => {
  const found = (source: string) => memberMePositions(source, ['assignee', 'reviewers']).length;
  expect(found("({ assignee: 'me' })")).toBe(1);
  expect(found('({ "assignee": { neq: "me" } })')).toBe(1);
  expect(found("({ reviewers: { containsAny: [ID, 'me'] } })")).toBe(1);
  expect(found("({ assignee: member.id, title: 'me' })")).toBe(0);
  expect(found("// assignee: 'me'\n({ note: \"the assignee: 'men' said\" })")).toBe(0);
  expect(memberMePositions("a;\n  ({ assignee: 'me' })", ['assignee'])).toEqual([
    { line: 2, column: 6, field: 'assignee' },
  ]);
});

it('types member IDs and members(), and refuses me before approval', async () => {
  const good = await check(`
    const { records } = await retainer.records.query('task', { filter: { assignee: { isNull: false } } });
    const task = records[0];
    if (task?.assignee) {
      const [person] = await retainer.members([task.assignee, ...task.reviewers]);
      const email: string | null | undefined = person?.email;
      await retainer.records.patch({ scope: 'job', step: 'x', item: '1' }, 'task', task.id, { reviewers: [task.assignee], assignee: null });
    }`);
  expect(good.problems).toEqual([]);
  const me = await check("await retainer.records.query('task', { filter: { assignee: 'me' } });");
  expect(me.artifact).toBeUndefined();
  expect(me.problems).toMatchObject([{ code: 'no_person' }]);
  const none = await check('await retainer.members();', { ...description, members: false });
  expect(none.artifact).toBeUndefined();
});
