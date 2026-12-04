import { z } from 'zod';
import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { agentAccessOf } from './access.js';

export const buildContextSchema = z.strictObject({
  chatId: z.uuid(),
  draftKey: z.string().regex(/^[a-zA-Z0-9_-]{1,96}:\d{1,6}:\d{1,8}$/),
});
type BuildContext = z.infer<typeof buildContextSchema>;

const savedFeature = z.enum(['dashboard', 'view']);
const feature = z.enum(['dashboard', 'view', 'routine']);
type Feature = z.infer<typeof feature>;

export const browserActivitySchema = z.discriminatedUnion('event', [
  z.strictObject({
    event: z.literal('preview'),
    feature,
    build: buildContextSchema,
    hasIssues: z.boolean(),
  }),
  z.strictObject({
    event: z.literal('open'),
    feature: savedFeature,
    visitId: z.uuid(),
    targetId: z.uuid(),
    hasIssues: z.boolean(),
  }),
]);

export async function recordBuild(
  tx: Tx,
  caller: Caller,
  feature: Feature,
  build: BuildContext | undefined,
  event: 'preview' | 'keep',
  targetId: string | null,
  hasIssues = false,
) {
  if (!build) return;
  const owner = agentAccessOf(caller, { keys: true })?.owner;
  if (!owner) return;
  const { chatId, draftKey } = build;
  await tx`
    insert into feature_activity (workspace_id, feature, event, event_key, chat_id, target_id, actor_id, has_issues)
    select workspace_id, ${feature}, ${event}, ${`${chatId}:${draftKey}`}, id, ${targetId}, ${owner}, ${hasIssues}
      from agent_sessions
      where workspace_id = ${caller.workspaceId} and id = ${chatId}
        and owner = ${owner} and kind = 'chat' and status = 'open'
    on conflict do nothing`;
}

export async function recordBrowserActivity(
  tx: Tx,
  caller: Caller,
  input: z.infer<typeof browserActivitySchema>,
) {
  if (input.event === 'preview') {
    await recordBuild(tx, caller, input.feature, input.build, 'preview', null, input.hasIssues);
    return;
  }
  const owner = agentAccessOf(caller, { keys: true })?.owner;
  if (!owner) return;
  const table = input.feature === 'dashboard' ? 'dashboards' : 'views';
  await tx`
    insert into feature_activity (workspace_id, feature, event, event_key, target_id, actor_id, has_issues)
    select workspace_id, ${input.feature}, 'open', ${input.visitId}, id, ${owner}, ${input.hasIssues}
      from ${tx(table)}
      where workspace_id = ${caller.workspaceId} and id = ${input.targetId}
        and (visibility = 'workspace' or (${!caller.staff} and created_by ->> 'type' = ${caller.actor.type}
          and created_by ->> 'id' = ${caller.actor.id}))
    on conflict do nothing`;
}

export async function recordRoutineApproval(tx: Tx, caller: Caller, version: string) {
  await tx`
    insert into feature_activity (workspace_id, feature, event, event_key, target_id, actor_id)
    values (${caller.workspaceId}, 'routine', 'approve', ${version}, ${version}, ${caller.actor.id})
    on conflict do nothing`;
}

/** Record the first admitted live run in the same transaction as its claim. */
export async function recordFirstLiveRun(tx: Tx, workspace: string, version: string, run: string) {
  await tx`
    insert into feature_activity (workspace_id, feature, event, event_key, target_id)
    values (${workspace}, 'routine', 'first_run', ${version}, ${run})
    on conflict do nothing`;
}
