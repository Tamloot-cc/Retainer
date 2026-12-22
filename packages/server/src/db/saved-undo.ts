import type { Actor } from '@retainer/shared';
import { AppError, notFound } from '../errors.js';
import { jsonValue, type Tx } from './tx.js';

/**
 * How the last change to a saved view or dashboard is undone (agent-trust
 * spec 6). Each item keeps one: its row before that change, or null when the
 * change created it. The feature that owns the item puts the row back.
 */
export type SavedKind = 'view' | 'dashboard';
export type SavedUndo = {
  id: string;
  kind: SavedKind;
  item_id: string;
  name: string;
  before: Record<string, unknown> | null;
  /** The item's `updated_at` after the change; null when the change deleted it. */
  after: string | null;
  undone_at: Date | null;
};

/** The parts of a caller an undo records. */
type Changer = { workspaceId: string; actor: Actor; person?: { id: string } | undefined };

const table = (kind: SavedKind) => (kind === 'view' ? 'views' : 'dashboards');

/** The item's whole row, to keep before changing it. The caller holds its lock. */
export async function savedRow(tx: Tx, kind: SavedKind, id: string) {
  const [row] = await tx<{ row: Record<string, unknown> }[]>`
    select to_jsonb(t) as row from ${tx(table(kind))} t where t.id=${id}`;
  if (!row) throw notFound(kind);
  return row.row;
}

/** Records how to undo the change just made. The one before it can't be undone any more. */
export async function saveUndo(
  tx: Tx,
  { workspaceId, actor, person }: Changer,
  kind: SavedKind,
  itemId: string,
  name: string,
  before: Record<string, unknown> | null,
): Promise<{ id: string }> {
  await tx`delete from saved_item_undos where workspace_id=${workspaceId}
    and created_at<now()-interval '30 days'`;
  const personId = actor.type === 'agent' && person ? person.id : null;
  const [undo] = await tx<{ id: string }[]>`
    insert into saved_item_undos(workspace_id,kind,item_id,name,before,after,actor,person_id)
    values(${workspaceId},${kind},${itemId},${name},${before && tx.json(jsonValue(before))},
      (select updated_at from ${tx(table(kind))} where id=${itemId}),${tx.json(actor)},${personId})
    on conflict (workspace_id,kind,item_id) do update set id=excluded.id,name=excluded.name,
      before=excluded.before,after=excluded.after,actor=excluded.actor,person_id=excluded.person_id,
      created_at=now(),undone_at=null
    returning id`;
  if (!undo) throw new Error('undo was not saved');
  return undo;
}

export async function findSavedUndo(tx: Tx, workspaceId: string, id: string) {
  const [undo] = await tx<SavedUndo[]>`
    select id,kind,item_id,name,before,after::text as after,undone_at from saved_item_undos
    where workspace_id=${workspaceId} and id=${id} and created_at>=now()-interval '30 days'`;
  return undo;
}

/**
 * Claims an undo after its item's lock, so it runs once and never over a
 * newer change. False when it already ran.
 */
export async function claimSavedUndo(tx: Tx, workspaceId: string, id: string) {
  const [claimed] = await tx`update saved_item_undos set undone_at=clock_timestamp()
    where workspace_id=${workspaceId} and id=${id} and undone_at is null returning id`;
  if (claimed) return true;
  if (await findSavedUndo(tx, workspaceId, id)) return false;
  throw savedChanged();
}

export const savedChanged = () =>
  new AppError(
    409,
    'undo_superseded',
    'This was changed again since. Read it and make the change you want.',
  );

/** What a person's agents changed in the last seven days. */
export function recentSavedChanges(tx: Tx, workspaceId: string, userId: string) {
  return tx<
    {
      id: string;
      kind: SavedKind;
      item_id: string;
      name: string;
      actor: Actor;
      created: boolean;
      deleted: boolean;
      at: Date;
      undone: boolean;
    }[]
  >`select id,kind,item_id,name,actor,before is null as created,after is null as deleted,
      created_at as at,undone_at is not null as undone
    from saved_item_undos where workspace_id=${workspaceId} and person_id=${userId}
      and created_at>now()-interval '7 days' order by created_at desc,id limit 50`;
}
