import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  SCHEMA_CHANGE_STATUSES,
  type SchemaChange,
  type SchemaChangeStatus,
} from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import { CircleCheck, CircleX, Clock, type LucideIcon, TriangleAlert } from 'lucide-react';
import { canMutate, useWorkspace } from '../../api/client.js';
import { ActorBadge } from '../../provenance/index.js';
import {
  Badge,
  Button,
  Empty,
  IconLabel,
  Muted,
  Notice,
  Panel,
  RelativeTime,
  Row,
  SelectMenu,
  Stack,
  Timeline,
  TimelineItem,
  type Tone,
} from '../../ui/index.js';
import { LocalizedQueryError, useView } from '../state.js';
import {
  isInitialWorkspaceSetup,
  SchemaChangeDetails,
  useSchemaChangeGroups,
  WorkspaceBindingChanges,
} from './change-details.js';
import {
  describeOperation,
  parseStatus,
  summarizeSchemaChange,
  useSchemaChanges,
} from './schema-model.js';

const STATUS: Record<
  SchemaChangeStatus,
  { label: ReturnType<typeof msg>; icon: LucideIcon; tone: Tone }
> = {
  applied: { label: msg`Applied`, icon: CircleCheck, tone: 'success' },
  proposed: { label: msg`Proposed`, icon: Clock, tone: 'pending' },
  rejected: { label: msg`Rejected`, icon: CircleX, tone: 'neutral' },
  failed: { label: msg`Failed`, icon: TriangleAlert, tone: 'error' },
};

export function HistoryTab() {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace(),
    { search, setSearch } = useView();
  const status = parseStatus(search.status);
  const changes = useSchemaChanges(status, search.cursor);
  const canAdmin = canMutate(session, 'admin');
  return (
    <Stack>
      <Row>
        <SelectMenu
          label={t`Status`}
          className="pointer-coarse:min-h-11"
          value={status ?? ''}
          options={[
            { value: '', label: t`All statuses` },
            ...SCHEMA_CHANGE_STATUSES.map((s) => ({
              value: s,
              label: i18n._(STATUS[s].label),
              content: <IconLabel icon={STATUS[s].icon}>{i18n._(STATUS[s].label)}</IconLabel>,
            })),
          ]}
          onChange={(next) => void setSearch({ status: next || undefined, cursor: undefined })}
        />
        {changes.data ? (
          <Muted>{t`${plural(changes.data.total, { one: '# change', other: '# changes' })}`}</Muted>
        ) : null}
      </Row>
      {changes.error ? (
        <LocalizedQueryError
          error={changes.error}
          title={t`Couldn’t load schema history`}
          retry={() => void changes.refetch()}
          retrying={changes.isFetching}
        />
      ) : null}
      {changes.isPending ? (
        <Notice>
          <Trans>Loading history…</Trans>
        </Notice>
      ) : null}
      {changes.data && !changes.data.changes.length ? (
        <Empty
          title={
            status ? t`No ${i18n._(STATUS[status].label).toLowerCase()} changes` : t`No changes yet`
          }
          description={t`Changes appear here when an agent proposes one or a template is applied.`}
        />
      ) : null}
      {changes.data?.changes.length ? (
        <Panel>
          <Timeline label={t`Schema changes`}>
            {changes.data.changes.map((c) => (
              <ChangeItem key={c.id} change={c} canDecide={canAdmin} />
            ))}
          </Timeline>
        </Panel>
      ) : null}
      {search.cursor || changes.data?.nextCursor ? (
        <Row>
          {search.cursor ? (
            <Button
              className="pointer-coarse:min-h-11"
              onClick={() => void setSearch({ cursor: undefined })}
            >
              <Trans>Newest</Trans>
            </Button>
          ) : null}
          {changes.data?.nextCursor ? (
            <Button
              className="pointer-coarse:min-h-11"
              onClick={() => void setSearch({ cursor: changes.data?.nextCursor ?? undefined })}
            >
              <Trans>Older changes</Trans>
            </Button>
          ) : null}
        </Row>
      ) : null}
    </Stack>
  );
}

function ChangeItem({ change, canDecide }: { change: SchemaChange; canDecide: boolean }) {
  const { t, i18n } = useLingui();
  const { objects } = useWorkspace().schema;
  const groups = useSchemaChangeGroups(change.operations);
  const s = STATUS[change.status];
  return (
    <TimelineItem icon={s.icon} tone={s.tone}>
      <Row>
        <Badge tone={s.tone}>{i18n._(s.label)}</Badge>
        {change.appliedVersion ? (
          <Muted>
            <Trans>v{change.appliedVersion}</Trans>
          </Muted>
        ) : null}
        {change.isDestructive ? (
          <Badge>
            <Trans>Destructive</Trans>
          </Badge>
        ) : isInitialWorkspaceSetup(change) ? (
          <Badge>
            <Trans>Initial workspace setup</Trans>
          </Badge>
        ) : null}
        <Muted>
          <RelativeTime at={change.createdAt} />
        </Muted>
      </Row>
      {groups.length ? (
        // What the change did (or, proposed, would do now), from the engine's diff.
        <>
          <div>{summarizeSchemaChange(groups, i18n)}</div>
          <SchemaChangeDetails groups={groups} />
        </>
      ) : (
        // No diff: a failed change, or one that changed nothing. Show what was asked.
        change.request.map((op, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a change's operations never reorder.
          <div key={i}>{describeOperation(op, objects, i18n)}</div>
        ))
      )}
      {change.workspaceBindingsDiff && (
        <WorkspaceBindingChanges diff={change.workspaceBindingsDiff} />
      )}
      {change.reason ? <Muted>“{change.reason}”</Muted> : null}
      <Row>
        <Muted>
          <Trans>By</Trans>
        </Muted>
        <ActorBadge actor={change.requestedBy} />
        {change.decidedBy ? (
          <>
            <Muted>{change.status === 'rejected' ? t`rejected by` : t`approved by`}</Muted>
            <ActorBadge actor={change.decidedBy} />
          </>
        ) : null}
      </Row>
      {change.error ? (
        <Notice
          error
        >{t`The structure change could not be applied. Check the affected records or proposal before trying again.`}</Notice>
      ) : null}
      {canDecide && change.status === 'proposed' ? (
        <Row>
          <Button size="small" className="pointer-coarse:min-h-11" asChild>
            <Link to="/review" search={{ tab: 'schema' }}>
              <Trans>Review in inbox</Trans>
            </Link>
          </Button>
        </Row>
      ) : null}
    </TimelineItem>
  );
}
