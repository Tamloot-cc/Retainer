import { Trans, useLingui } from '@lingui/react/macro';
import type { Actor, AssertionView, FactSource, FieldView, Provenance } from '@retainer/shared';
import { Bot, Cog, Plug, UserRound } from 'lucide-react';
import type { ReactNode } from 'react';
import { useWorkspace } from '../api/client.js';
import { fields } from '../fields/index.js';
import { isolate, useUiFormat } from '../locales/format.js';
import { eventTitle, objectLabel } from '../routes/state.js';
import { objectColor } from '../ui/colors.js';
import {
  Button,
  EntryQuote,
  EventLink,
  IdentityTag,
  Muted,
  ObjectIcon,
  PanelBody,
  Popover,
  ReviewLink,
  Row,
  Sourced,
  Stack,
  Tooltip,
} from '../ui/index.js';
import { actorLabel, actorWords } from './actor.js';

const actorIcons = { agent: Bot, user: UserRound, integration: Plug, system: Cog };
/** What a badge or mark shows of an actor; no `kind` when the label already says it. */
function useActorParts(actor: Actor) {
  const { i18n } = useLingui();
  const label = actorLabel(actor, i18n);
  const kind = i18n._(actorWords[actor.type]);
  return {
    label,
    kind: kind === label ? null : kind,
    Icon: actorIcons[actor.type],
    identity: `actor:${actor.type}:${actor.id}`,
  };
}
export function ActorBadge({ actor }: { actor: Actor }) {
  const { label, kind, Icon, identity } = useActorParts(actor);
  return (
    <IdentityTag identity={identity}>
      <Icon size={12} aria-hidden className="shrink-0" />
      <span className="truncate" title={label}>
        <bdi>{label}</bdi>
      </span>
      {kind ? <span className="shrink-0">· {kind}</span> : null}
    </IdentityTag>
  );
}
/** Who acted, where that is a side note: an icon with the details on hover, focus or tap. */
export function ActorMark({ actor }: { actor: Actor }) {
  const { label, kind, Icon, identity } = useActorParts(actor);
  return (
    <Tooltip
      triggerLabel={kind ? `${label} · ${kind}` : label}
      content={
        <>
          <bdi>{label}</bdi>
          {kind ? <Muted small> · {kind}</Muted> : null}
        </>
      }
    >
      <IdentityTag identity={identity}>
        <Icon size={14} aria-hidden className="my-0.5 shrink-0" />
      </IdentityTag>
    </Tooltip>
  );
}
/** What a fact rests on: each source event with its quote, or its author alone. */
export function FactSources({ sources }: { sources: FactSource[] }) {
  if (!sources.length)
    return (
      <Muted key="none" small>
        <Trans>No source event</Trans>
      </Muted>
    );
  return sources.map((s) => (
    <Stack key={s.event} gap="small">
      <EventLink id={s.event}>
        <Trans>Source event</Trans>
      </EventLink>
      {s.quote ? <EntryQuote>{s.quote}</EntryQuote> : null}
    </Stack>
  ));
}
export function AssertionSource({ assertion }: { assertion: AssertionView }) {
  const { t } = useLingui();
  const { schema } = useWorkspace();
  const format = useUiFormat();
  return (
    <Stack>
      <ActorBadge actor={assertion.actor} />
      <Muted>
        <Trans>Observed {format.timestamp(new Date(assertion.observedAt))}</Trans>
      </Muted>
      {assertion.source ? (
        <Row>
          <SourceBadge
            type={assertion.source.type}
            label={objectLabel(schema, assertion.source.type)}
          />
          <EventLink id={assertion.source.id}>
            {eventTitle(assertion.source)} · {format.date(new Date(assertion.source.occurredAt))}
          </EventLink>
        </Row>
      ) : (
        <Muted>
          {assertion.sourceRecordId ? t`Source event no longer available` : t`No source event`}
        </Muted>
      )}
      {assertion.isInitial ? (
        <Muted>
          <Trans>Recorded when the event was logged</Trans>
        </Muted>
      ) : null}
      {assertion.reviewedBy ? (
        <Row>
          <Muted>
            <Trans>Reviewed by</Trans>
          </Muted>
          <ActorBadge actor={assertion.reviewedBy} />
        </Row>
      ) : null}
    </Stack>
  );
}
export function SourcedValue({
  provenance,
  viewer,
  field,
  block = false,
  children,
}: {
  provenance?: Provenance;
  viewer: Actor;
  field: FieldView;
  block?: boolean;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const a = provenance?.assertion;
  const other = a && (a.actor.type !== viewer.type || a.actor.id !== viewer.id);
  return (
    <Row>
      {!other ? (
        children
      ) : block ? (
        <>
          {children}
          <Popover
            label={t`Source for ${isolate(field.label)}`}
            trigger={
              <Button
                variant="ghost"
                size="small"
                aria-label={t`Source for ${isolate(field.label)}`}
              >
                <Trans>Source</Trans>
              </Button>
            }
          >
            <PanelBody>
              <AssertionSource assertion={a} />
            </PanelBody>
          </Popover>
        </>
      ) : (
        <Tooltip content={<AssertionSource assertion={a} />}>
          <Sourced>{children}</Sourced>
        </Tooltip>
      )}
      {provenance?.pendingAssertionIds.length ? (
        <Tooltip content={<PendingPreview field={field} assertion={provenance.pendingAssertion} />}>
          <ReviewLink
            id={provenance.pendingAssertion?.id ?? provenance.pendingAssertionIds[0] ?? ''}
          >
            <Trans>Pending review</Trans>
            {provenance.pendingAssertionIds.length > 1
              ? ` (${provenance.pendingAssertionIds.length})`
              : ''}
          </ReviewLink>
        </Tooltip>
      ) : null}
    </Row>
  );
}

function PendingPreview({
  field,
  assertion,
}: {
  field: FieldView;
  assertion?: AssertionView | null;
}) {
  const Display = fields[field.type].Display;
  return (
    <Stack>
      <Muted>
        <Trans>Proposed value</Trans>
      </Muted>
      {assertion ? (
        <Display
          field={field}
          value={assertion.value}
          references={assertion.relationReferences}
          members={assertion.members}
        />
      ) : (
        <Muted>
          <Trans>Open the review item to see its proposal.</Trans>
        </Muted>
      )}
    </Stack>
  );
}

export function SourceBadge({ type, label }: { type: string; label: string }) {
  return (
    <IdentityTag identity={type} color={objectColor(type)}>
      <ObjectIcon name={type} objectClass="event" size={12} />
      <span className="truncate" title={label}>
        {label}
      </span>
    </IdentityTag>
  );
}
