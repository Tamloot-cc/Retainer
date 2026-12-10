import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const actor = { type: 'system', id: 'job-plan-names-test' };

async function plan() {
  const organizationId = randomUUID();
  const workspaceId = randomUUID();
  const planId = randomUUID();
  await db.owner`insert into organizations(id,name) values(${organizationId},'Job names')`;
  await db.owner`insert into workspaces(id,organization_id,slug,name)
    values(${workspaceId},${organizationId},${workspaceId},'Job names')`;
  await db.owner`insert into job_plans(id,workspace_id,kind,created_by)
    values(${planId},${workspaceId},'shared',${db.owner.json(actor)})`;
  return { workspaceId, planId };
}

it('names versions saved before names existed from their goal, on one line and within 60 characters', async () => {
  const backfill = await readFile(
    new URL('../../drizzle/0239_job_plan_names_backfill.sql', import.meta.url),
    'utf8',
  );
  const { workspaceId, planId } = await plan();
  const long = `Remind every patient who has a treatment booked in the next two days how to prepare`;
  const goals = [
    'Follow up with Dana',
    '  Send the weekly\n\n  summary   to the team  ',
    long,
    '   ',
  ];
  // The transaction rolls back, so the table keeps its constraint for other tests.
  const rollback = new Error('rollback');
  let names: string[] = [];
  await db.owner
    .begin(async (tx) => {
      // Recreate the table as it was between the column and the requirement.
      await tx`alter table job_plan_versions drop constraint job_version_name`;
      await tx`alter table job_plan_versions alter column name drop not null`;
      for (const [index, goal] of goals.entries())
        await tx`insert into job_plan_versions(workspace_id,plan_id,number,goal,completion_criteria,
          source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by)
        values(${workspaceId},${planId},${index + 1},${goal},'Done','source','digest','1','{}','{}',
          '{}','{}',${tx.json(actor)})`;
      await tx.unsafe(backfill);
      const rows = await tx<{ name: string }[]>`select name from job_plan_versions
      where plan_id=${planId} order by number`;
      names = rows.map(({ name }) => name);
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
  expect(names).toEqual([
    'Follow up with Dana',
    'Send the weekly summary to the team',
    `${long.slice(0, 59).trimEnd()}…`,
    'Untitled job',
  ]);
  expect(names.every((name) => [...name].length <= 60)).toBe(true);
});

it('refuses a version name that is empty or longer than 60 characters', async () => {
  const { workspaceId, planId } = await plan();
  const insert = (name: string) =>
    db.owner`insert into job_plan_versions(workspace_id,plan_id,number,name,goal,completion_criteria,
        source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by)
      values(${workspaceId},${planId},(select coalesce(max(number),0)+1 from job_plan_versions where plan_id=${planId}),
        ${name},'Goal','Done','source','digest','1','{}','{}','{}','{}',${db.owner.json(actor)})`;
  await expect(insert('')).rejects.toThrow(/job_version_name/);
  await expect(insert('A'.repeat(61))).rejects.toThrow(/job_version_name/);
  await expect(insert('A'.repeat(60))).resolves.toBeDefined();
});
