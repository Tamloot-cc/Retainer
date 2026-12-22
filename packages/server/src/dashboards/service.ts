import {
  type Actor,
  type DashboardSummary,
  type DashboardVisibility,
  dashboardAggregateData,
  dashboardRecordData,
  SAVED_VIEW_VISIBILITIES,
  type SavedDashboard,
  sameActor,
} from '@retainer/shared';
import { z } from 'zod';
import { agentAccessOf } from '../agent-runtime/access.js';
import { buildContextSchema, recordBuild } from '../agent-runtime/feature-activity.js';
import { type Caller, viewReader } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { aggregateInputSchema } from '../records/aggregate.js';
import { queryInputSchema } from '../records/query.js';
import { aggregate, findRecords } from '../records/service.js';
import { type CompiledSchema, getSchema, objectNamed } from '../schema/compiled.js';
import { checkDashboardMetrics, type DashboardRecordRead } from './check.js';
import { translateDashboard } from './translate.js';

const visibility = z.enum(SAVED_VIEW_VISIBILITIES);
const name = z.string().trim().min(1).max(100);
const chatId = z.uuid().nullable().optional();
export const dashboardChatFilter = z.uuid().optional();
export const createDashboardSchema = z.strictObject({
  name,
  program: z.string(),
  build: buildContextSchema.optional(),
  visibility: visibility.default('private'),
  chatId,
});
export const updateDashboardSchema = z.strictObject({
  name: name.optional(),
  program: z.string().optional(),
  visibility: visibility.optional(),
  chatId,
  build: buildContextSchema.optional(),
  position: z.number().finite().optional(),
  expectedUpdatedAt: z.iso.datetime({ offset: true }),
});

type Row = {
  id: string;
  name: string;
  program: string;
  visibility: DashboardVisibility;
  position: number;
  chat_id: string | null;
  created_by: Actor;
  updated_by: Actor;
  created_at: Date;
  updated_at: Date;
};
const ownerOf = (caller: Caller) => agentAccessOf(caller, { keys: true })?.owner ?? null;

function visible(tx: Tx, caller: Caller, delegated = false) {
  if (caller.staff) return tx`d.visibility = 'workspace'`;
  const { actor } = caller;
  const reader = delegated ? viewReader(caller) : undefined;
  return tx`(d.visibility = 'workspace'
    or (d.created_by ->> 'type' = ${actor.type} and d.created_by ->> 'id' = ${actor.id})
    ${reader ? tx`or (d.created_by ->> 'type' = ${reader.type} and d.created_by ->> 'id' = ${reader.id})` : tx``})`;
}

async function ownedChat(tx: Tx, caller: Caller, id: string, lock = false) {
  const [row] = await tx<{ id: string }[]>`
    select id from agent_sessions where id = ${id} and owner = ${ownerOf(caller)}
      and kind = 'chat' and status = 'open' ${lock ? tx`for share` : tx``}`;
  return !!row;
}

async function validateChat(tx: Tx, caller: Caller, id?: string | null) {
  if (id && !(await ownedChat(tx, caller, id, true)))
    throw new AppError(422, 'invalid_dashboard_chat', 'Choose an open chat you own');
}

function summary(row: Omit<Row, 'program'>, chat: string | null): DashboardSummary {
  return {
    id: row.id,
    name: row.name,
    position: row.position,
    visibility: row.visibility,
    chatId: chat,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function present(
  tx: Tx,
  caller: Caller,
  schema: CompiledSchema,
  row: Row,
): Promise<SavedDashboard> {
  const chat = row.chat_id && (await ownedChat(tx, caller, row.chat_id)) ? row.chat_id : null;
  const { program, issues } = await translateDashboard(tx, row.program, schema, 'read');
  return { ...summary(row, chat), program, issues };
}

async function workspace<T>(
  sql: Sql,
  caller: Caller,
  mode: 'read' | 'readSchema' | 'write',
  fn: (tx: Tx) => Promise<T>,
) {
  return inWorkspace(sql, caller.workspaceId, async (tx) => {
    if (mode !== 'read') await lockSchemaShared(tx, caller.workspaceId);
    await admitCaller(tx, caller, mode === 'write');
    return fn(tx);
  });
}

async function load(
  tx: Tx,
  caller: Caller,
  id: string,
  lock = false,
  delegated = false,
): Promise<Row> {
  const [row] = await tx<Row[]>`
    select d.* from dashboards d where d.id = ${id} and ${visible(tx, caller, delegated)}
    ${lock ? tx`for update` : tx``}`;
  if (!row) throw notFound('dashboard');
  return row;
}

export async function storedDashboardProgram(tx: Tx, program: string, schema: CompiledSchema) {
  const result = await translateDashboard(tx, program, schema, 'store');
  if (result.issues.length)
    throw new AppError(422, 'invalid_dashboard', 'Dashboard program is invalid', {
      problems: result.issues,
    });
  return result.program;
}

export async function listDashboards(sql: Sql, caller: Caller, chat?: string, delegated = false) {
  return workspace(sql, caller, 'read', async (tx) => {
    if (chat !== undefined && !(await ownedChat(tx, caller, chat))) throw notFound('chat');
    const rows = await tx<Omit<Row, 'program'>[]>`
      select d.id, d.name, d.visibility, d.position, d.created_by, d.updated_by, d.created_at, d.updated_at,
        s.id as chat_id
      from dashboards d left join agent_sessions s on s.id = d.chat_id
        and s.owner = ${ownerOf(caller)} and s.kind = 'chat' and s.status = 'open'
      where ${visible(tx, caller, delegated)} ${chat ? tx`and s.id = ${chat}` : tx``}
      order by d.position, d.created_at, d.id`;
    return { dashboards: rows.map((row) => summary(row, row.chat_id)) };
  });
}

export function readDashboard(sql: Sql, caller: Caller, id: string, delegated = false) {
  return workspace(sql, caller, 'readSchema', (tx) =>
    readDashboardInTransaction(tx, caller, id, delegated),
  );
}

export async function readDashboardInTransaction(
  tx: Tx,
  caller: Caller,
  id: string,
  delegated = false,
) {
  return present(
    tx,
    caller,
    await getSchema(tx, caller.workspaceId),
    await load(tx, caller, id, false, delegated),
  );
}

export function createDashboard(
  sql: Sql,
  caller: Caller,
  input: z.infer<typeof createDashboardSchema>,
) {
  return workspace(sql, caller, 'write', (tx) => createDashboardInTransaction(tx, caller, input));
}

export async function createDashboardInTransaction(
  tx: Tx,
  caller: Caller,
  input: z.infer<typeof createDashboardSchema>,
) {
  if (caller.staff && (input.visibility !== 'workspace' || input.chatId))
    throw forbidden('Staff can save workspace dashboards without a linked chat');
  await validateChat(tx, caller, input.chatId);
  const schema = await getSchema(tx, caller.workspaceId);
  const program = await storedDashboardProgram(tx, input.program, schema);
  const [row] = await tx<Row[]>`
    insert into dashboards (workspace_id, name, program, visibility, position, chat_id, created_by, updated_by)
    values (${caller.workspaceId}, ${input.name}, ${program}, ${input.visibility},
      (select coalesce(max(d.position), 0) + 1 from dashboards d where ${visible(tx, caller)}),
      ${input.chatId ?? null}, ${tx.json(caller.actor)}, ${tx.json(caller.actor)})
    returning *`;
  if (!row) throw new Error('Dashboard insert returned no row');
  await recordBuild(tx, caller, 'dashboard', input.build, 'keep', row.id);
  return present(tx, caller, schema, row);
}

export function updateDashboard(
  sql: Sql,
  caller: Caller,
  id: string,
  input: z.infer<typeof updateDashboardSchema>,
) {
  return workspace(sql, caller, 'write', (tx) =>
    updateDashboardInTransaction(tx, caller, id, input),
  );
}

export async function updateDashboardInTransaction(
  tx: Tx,
  caller: Caller,
  id: string,
  input: z.infer<typeof updateDashboardSchema>,
) {
  if (caller.staff && (input.visibility === 'private' || input.chatId))
    throw forbidden('Staff can save workspace dashboards without a linked chat');
  // Chat deletion locks the chat, then clears the dashboard's foreign key.
  await validateChat(tx, caller, input.chatId);
  const before = await load(tx, caller, id, true);
  if (before.updated_at.getTime() !== new Date(input.expectedUpdatedAt).getTime())
    throw new AppError(409, 'dashboard_changed', 'This dashboard changed since you opened it');
  if (
    input.visibility &&
    input.visibility !== before.visibility &&
    !sameActor(before.created_by, caller.actor)
  )
    throw forbidden('Only the dashboard creator can change visibility');
  const schema = await getSchema(tx, caller.workspaceId);
  const program =
    input.program === undefined
      ? before.program
      : await storedDashboardProgram(tx, input.program, schema);
  const [row] = await tx<Row[]>`
    update dashboards set name = ${input.name ?? before.name}, program = ${program},
      visibility = ${input.visibility ?? before.visibility}, position = ${input.position ?? before.position},
      chat_id = ${input.chatId === undefined ? before.chat_id : input.chatId},
      updated_by = ${tx.json(caller.actor)},
      updated_at = greatest(date_trunc('milliseconds', clock_timestamp()),
        date_trunc('milliseconds', updated_at) + interval '1 millisecond')
    where id = ${id} returning *`;
  if (!row) throw notFound('dashboard');
  if (input.program !== undefined)
    await recordBuild(tx, caller, 'dashboard', input.build, 'keep', row.id);
  return present(tx, caller, schema, row);
}

export function deleteDashboard(sql: Sql, caller: Caller, id: string) {
  return workspace(sql, caller, 'write', async (tx) => {
    const rows =
      await tx`delete from dashboards d where d.id = ${id} and ${visible(tx, caller)} returning id`;
    if (!rows.length) throw notFound('dashboard');
  });
}

export async function checkDashboard(sql: Sql, caller: Caller, program: string) {
  const { blocking: _blocking, ...checked } = await checkDashboardForBuild(sql, caller, program);
  return checked;
}

export async function checkDashboardForBuild(sql: Sql, caller: Caller, program: string) {
  const {
    issues: problems,
    queries,
    parsed,
    schema,
  } = await workspace(sql, caller, 'readSchema', async (tx) => {
    const schema = await getSchema(tx, caller.workspaceId);
    return { ...(await translateDashboard(tx, program, schema, 'store')), schema };
  });
  const checked: { statement: string; rows: number }[] = [];
  if (problems.length) return { ok: false, problems, blocking: problems, queries: checked };
  const results = new Map<string, unknown>();
  const recordReads = new Map<string, DashboardRecordRead>();
  const empty = new Set<string>();
  for (const query of queries) {
    const { statement } = query;
    try {
      if (query.tool === 'query_records') {
        const { object, fields, ...input } = query.args;
        const page = await findRecords(
          sql,
          caller,
          object,
          queryInputSchema.parse({
            ...input,
            include: ['relationReferences', 'memberReferences'],
          }),
        );
        results.set(
          statement,
          dashboardRecordData(page, object, fields, (type, name) =>
            objectNamed(schema, type)?.fieldsByName.get(name),
          ),
        );
        recordReads.set(statement, { args: query.args, truncated: page.nextCursor !== null });
        checked.push({ statement, rows: page.records.length });
        if (!page.records.length) {
          empty.add(statement);
          problems.push({ statement, message: 'The query returned no records' });
        }
      } else {
        const { object, ...input } = query.args;
        const result = await aggregate(sql, caller, object, aggregateInputSchema.parse(input));
        results.set(statement, dashboardAggregateData(result));
        checked.push({ statement, rows: result.total });
      }
    } catch (error) {
      const message =
        error instanceof AppError || error instanceof z.ZodError
          ? error.message
          : 'The query failed';
      problems.push({ statement, message });
    }
  }
  const metrics = parsed ? checkDashboardMetrics(parsed, results, recordReads, schema) : [];
  problems.push(...metrics);
  // Missing example rows and temporary read failures cannot establish that
  // a metric is malformed. Check metrics with usable inputs before preparing.
  for (const statement of empty) results.delete(statement);
  const blocking =
    parsed && empty.size ? checkDashboardMetrics(parsed, results, recordReads, schema) : metrics;
  return { ok: problems.length === 0, problems, blocking, queries: checked };
}
