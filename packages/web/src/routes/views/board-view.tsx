import { Trans, useLingui } from '@lingui/react/macro';
import type {
  AggregateGroup,
  AggregateInput,
  FieldView,
  GroupMatch,
  MemberReferences,
  ObjectView,
  PresentedRecord,
  QueryInput,
  RecordReference,
  SavedView,
} from '@retainer/shared';
import { displayViewGroups } from '@retainer/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { api, useWorkspace } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';
import { fields } from '../../fields/index.js';
import { isolate } from '../../locales/format.js';
import { categoryColor } from '../../ui/colors.js';
import {
  Board,
  BoardCard,
  BoardColumn,
  Button,
  type CardField,
  CardPreview,
  ColumnNote,
  DragArea,
  Inset,
  Notice,
} from '../../ui/index.js';
import { withEventValues } from '../events/event-list.js';
import type { MoveNotice } from '../records/record-move.js';
import { useRecordMoves } from '../records/record-move.js';
import { isWritable } from '../records/write-model.js';
import { QueryError, ReadMore, recordTitle } from '../state.js';
import { defaultColumnOrder, formatAggregate } from './list-state.js';
import { MissingLayoutField } from './view-bar.js';
import {
  andFilter,
  type BoardGroup,
  groupCondition,
  groupDisplayLabel,
  groupKey,
} from './views-state.js';

const PAGE_SIZE = 25;
/** How many of the view's fields a card shows under its title. */
const CARD_FIELDS = 4;

/** A card's record, with the labels of the records and members it links to. */
type Card = {
  record: PresentedRecord;
  references: Record<string, RecordReference> | undefined;
  members: MemberReferences | undefined;
};
/** Records on the move: the value each is moving to, and its card. */
type Moving = Record<string, { value: unknown; item: Card }>;

/**
 * A board: one column per option of the view's group field, then "No
 * value", each a filtered query of its own with "Show more". Dragging a card
 * to another column changes the record's group field.
 */
export function BoardView({
  object,
  view,
  filter,
  search,
  sort,
  order,
  writable,
  selected,
  onOpen,
  onAdd,
  onChangeView,
}: {
  object: ObjectView;
  view: SavedView;
  filter: Record<string, unknown> | undefined;
  search?: string;
  sort: QueryInput['sort'];
  /** The view's visible fields, in order; cards show the first few. */
  order: string[] | undefined;
  /** Can write: cards can be dragged, and the view changed. */
  writable: boolean;
  selected: string | undefined;
  onOpen: (id: string) => void;
  /** Opens the create form with a column's value filled in; absent when nobody creates here. */
  onAdd?: (values: Record<string, unknown>, trigger: HTMLElement) => void;
  onChangeView: (change: { groupBy: string }) => void;
}) {
  const { t, i18n } = useLingui();
  const field = object.fields.find((f) => f.name === view.groupBy);
  const moves = useRecordMoves<Card>();

  const { session } = useWorkspace();
  const name = object.nameSingular;
  // Each column's count and header total, over the view's filter.
  const totalsInput: AggregateInput = {
    filter,
    search,
    viewGroups: { hidden: view.hiddenGroups },
    ...(field ? { groupBy: field.name } : {}),
    aggregates: view.groupAggregate ? [view.groupAggregate] : [],
  };
  const totals = useQuery({
    queryKey: [session.workspace.id, 'aggregate', name, totalsInput],
    queryFn: ({ signal }) => api.aggregate(name, totalsInput, signal),
    enabled: !!field,
  });

  if (!field)
    return (
      <MissingLayoutField
        object={object}
        view={view}
        kind="board"
        writable={writable}
        onChoose={(groupBy) => onChangeView({ groupBy })}
      />
    );

  const groups = displayViewGroups(totals.data?.groups ?? [], view, field).map((group) => ({
    ...group,
    label: groupDisplayLabel(group, field, i18n),
    key: group.overflow ? 'overflow' : groupKey(group.value),
  }));
  const cardFields = (order ?? defaultColumnOrder(object))
    .filter((n) => n !== field.name && n !== object.labelField)
    .map((n) => object.fields.find((f) => f.name === n))
    .filter((f): f is FieldView => !!f);
  const aggregateField = view.groupAggregate
    ? object.fields.find((f) => f.name === view.groupAggregate?.field)
    : undefined;
  const draggable = writable && isWritable(field);

  const toCard = ({ record, references, members }: Card) => ({
    title: recordTitle(record),
    fields: cardFields
      .filter((f) => !fields[f.type].isEmpty(record.fields[f.name]))
      .slice(0, CARD_FIELDS)
      .map((f): CardField => {
        const Display = fields[f.type].Display;
        return {
          name: f.name,
          label: f.label,
          value: (
            <Display
              field={f}
              value={record.fields[f.name]}
              compact
              references={references}
              members={members}
            />
          ),
        };
      }),
  });
  // Records can't be moved to "Other", or to someone who can't be assigned.
  const isLocked = (group: (typeof groups)[number]) =>
    !!group.overflow || (!!group.memberStatus && group.memberStatus !== 'active');
  const groupOf = (key: string) => groups.find((g) => g.key === key);

  return (
    <>
      {moves.notice ? <MoveNoticeBar notice={moves.notice} onDismiss={moves.dismiss} /> : null}
      {totals.error ? (
        <Inset>
          <QueryError
            error={totals.error}
            title={t`Couldn’t load board totals`}
            retry={() => void totals.refetch()}
            retrying={totals.isFetching}
          />
        </Inset>
      ) : null}
      {!totals.data && field.type !== 'select' && !totals.error && (
        <Notice>
          <Trans>Loading groups…</Trans>
        </Notice>
      )}
      {totals.data && !groups.length ? (
        <Inset>
          <Notice>
            {view.hideEmptyGroups === false || field.type !== 'member' ? (
              <Trans>No groups to display.</Trans>
            ) : (
              <Trans>
                No columns have records. To show a column for every member, turn off Hide empty
                groups in Board options.
              </Trans>
            )}
          </Notice>
        </Inset>
      ) : null}
      <DragArea<Card>
        names={{
          item: (card) => recordTitle(card.record),
          target: (key) => `the ${groupOf(key)?.label ?? ''} column`,
        }}
        overlay={(card) => <CardPreview {...toCard(card)} />}
        onMove={(card, key) => {
          const group = groupOf(key);
          if (group && !isLocked(group)) void moves.move(card, field, group.value, group.label);
        }}
      >
        <Board label={t`${isolate(object.labelPlural)} by ${isolate(field.label)}`}>
          {groups.map((group) => (
            <Column
              key={group.key}
              object={object}
              field={field}
              group={group}
              filter={filter}
              search={search}
              sort={sort}
              total={totals.data ? group.total : undefined}
              meta={
                aggregateField && view.groupAggregate ? (
                  <ColumnTotal field={aggregateField} group={group} />
                ) : undefined
              }
              moving={moves.moving}
              draggable={draggable}
              locked={isLocked(group)}
              onAdd={
                draggable && onAdd && !isLocked(group)
                  ? (trigger) =>
                      onAdd(group.value === null ? {} : { [field.name]: group.value }, trigger)
                  : undefined
              }
              selected={selected}
              onOpen={onOpen}
              toCard={toCard}
            />
          ))}
        </Board>
      </DragArea>
    </>
  );
}

function ColumnTotal({ field, group }: { field: FieldView; group: AggregateGroup | undefined }) {
  const { i18n } = useLingui();
  const value = group?.values[0];
  return value ? formatAggregate(field, value, i18n) : null;
}

function MoveNoticeBar({ notice, onDismiss }: { notice: MoveNotice; onDismiss: () => void }) {
  return (
    <Inset>
      <Notice error={notice.error} onDismiss={onDismiss}>
        {notice.text}
      </Notice>
    </Inset>
  );
}

/** One column's records: its own query, plus cards moving in, minus cards moving out. */
function Column({
  object,
  field,
  group,
  filter,
  search,
  sort,
  total,
  meta,
  moving,
  draggable,
  locked,
  selected,
  onOpen,
  onAdd,
  toCard,
}: {
  object: ObjectView;
  field: FieldView;
  group: BoardGroup & { match?: GroupMatch; overflow?: true };
  filter: Record<string, unknown> | undefined;
  search?: string;
  sort: QueryInput['sort'];
  total: number | undefined;
  meta: React.ReactNode;
  moving: Moving;
  draggable: boolean;
  locked: boolean;
  selected: string | undefined;
  onOpen: (id: string) => void;
  onAdd?: (trigger: HTMLElement) => void;
  toCard: (card: Card) => { title: string; fields: CardField[] };
}) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const name = object.nameSingular;
  const input: QueryInput = {
    search,
    filter: group.match ? filter : andFilter(filter, groupCondition(field, group.value)),
    groupMatch: group.match,
    ...(sort ? { sort } : {}),
    limit: PAGE_SIZE,
    include: ['relationReferences', 'memberReferences'],
  };
  const query = useInfiniteQuery({
    queryKey: [session.workspace.id, 'records', name, 'board', input],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.queryRecords(name, { ...input, cursor: context.pageParam }, context.signal),
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  const cards: Card[] = (query.data?.pages ?? []).flatMap((page) =>
    // An event's built-in columns read like fields on its card.
    page.records.map((record) => ({
      record: withEventValues(record),
      references: page.relationReferences,
      members: page.members,
    })),
  );
  const here = new Set(cards.map((c) => c.record.id));
  // Cards on the move show where they are going while the move saves.
  const isHere = (id: string) => groupKey(moving[id]?.value as string | null) === group.key;
  const incoming = Object.entries(moving)
    .filter(([id]) => isHere(id) && !here.has(id))
    .map(([, m]) => m.item);
  const outgoing = new Set(Object.keys(moving).filter((id) => here.has(id) && !isHere(id)));
  const shown = [...incoming, ...cards.filter((c) => !outgoing.has(c.record.id))];
  const count = total === undefined ? undefined : total + incoming.length - outgoing.size;

  return (
    <BoardColumn
      id={group.key}
      title={group.label}
      color={group.value === null ? undefined : categoryColor(group.value)}
      count={count}
      meta={meta}
      locked={locked || !draggable}
      action={
        onAdd ? (
          <Button
            variant="ghost"
            size="iconSmall"
            touch
            aria-label={t`Add ${isolate(object.labelSingular)} to ${isolate(group.label)}`}
            title={t`Add ${isolate(object.labelSingular)}`}
            onClick={(event) => onAdd(event.currentTarget)}
          >
            <Plus size={14} aria-hidden />
          </Button>
        ) : undefined
      }
      footer={
        <ReadMore
          compact
          query={query}
          label={t`Show more`}
          failure={t`Couldn’t load more cards`}
        />
      }
    >
      {query.error && !query.isFetchNextPageError ? (
        <QueryError
          error={query.error}
          title={t`Couldn’t load this column`}
          stale={query.data ? t`Showing the last loaded cards.` : undefined}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {query.isPending ? (
        <ColumnNote>
          <Trans>Loading…</Trans>
        </ColumnNote>
      ) : shown.length ? (
        shown.map((card) => (
          <BoardCard
            key={card.record.id}
            id={card.record.id}
            column={group.key}
            item={card}
            {...toCard(card)}
            // One move at a time: a card saving its move can't be moved again.
            draggable={draggable && !Object.hasOwn(moving, card.record.id)}
            selected={selected === card.record.id}
            pending={Object.hasOwn(moving, card.record.id)}
            onOpen={() => onOpen(card.record.id)}
          />
        ))
      ) : !query.error ? (
        <ColumnNote>{t`No ${isolate(object.labelPlural)}`}</ColumnNote>
      ) : null}
    </BoardColumn>
  );
}
