import type { MessageDescriptor } from '@lingui/core';
import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import { isInverseRelation } from '@retainer/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { Ellipsis } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { fields } from '../../fields/index.js';
import { ActorMark } from '../../provenance/index.js';
import {
  Button,
  Dialog,
  EntryText,
  Muted,
  Notice,
  ObjectIcon,
  Page,
  Panel,
  Property,
  PropertyList,
  RecordAvatar,
  Stack,
  useListReturn,
} from '../../ui/index.js';
import { DISMISS_SHORTCUT, SUBMIT_SHORTCUT } from '../../ui/keyboard.js';
import { Menu, MenuAction } from '../../ui/menu.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { DeveloperFacts, useAgentDescription, useApiName } from '../developer.js';
import { MemoryTabs, useMemoryNav } from '../records/record-memory.js';
import { useRecord } from '../records/record-view.js';
import { recordWriteFailure } from '../records/words.js';
import {
  classLabel,
  eventChannelLabel,
  eventTitle,
  failedToLoad,
  objectByName,
  QueryError,
} from '../state.js';
import { EventDetailsView, EventTime } from './event-details.js';

/**
 * One event (`GET /v1/events/:id`): its type, time, channel, participants and
 * `about` records, its other fields, then its comments, the claims citing it
 * and the history of its fields.
 */
export function EventPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  return <EventView key={id} id={id} />;
}

function EventView({ id }: { id: string }) {
  const { t, i18n } = useLingui();
  const { session, schema } = useWorkspace(),
    client = useQueryClient(),
    nav = useMemoryNav(),
    apiName = useApiName(),
    agentDescription = useAgentDescription(),
    backToList = useListReturn();
  // The record read: it carries the tab counts, and the sheet shares its cache.
  const query = useRecord(id);
  const [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false),
    [deletedMessage, setDeletedMessage] = useState<MessageDescriptor>();
  const [recovery, setRecovery] = useState<{
    text: MessageDescriptor;
    uncertain: boolean;
    error: boolean;
  }>();
  const safe = useRef<HTMLButtonElement>(null);
  const desktopDelete = useRef<HTMLButtonElement>(null);
  const eventMenu = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirm && !busy && recovery) safe.current?.focus();
  }, [confirm, busy, recovery]);
  const canWrite = canMutate(session);
  usePageShortcuts(
    canWrite && query.data?.event && !deletedMessage
      ? { label: t`Event`, entries: [[t`Post a comment in Comments`, SUBMIT_SHORTCUT]] }
      : undefined,
  );
  async function finishDeletion(text: MessageDescriptor) {
    setDeletedMessage(text);
    setConfirm(false);
    client.removeQueries({ queryKey: [session.workspace.id, 'record', id] });
    await client.invalidateQueries({ queryKey: [session.workspace.id] });
  }
  async function remove() {
    if (busy || recovery?.uncertain) return;
    setBusy(true);
    setRecovery(undefined);
    try {
      const result = await api.deleteEvent(id);
      await finishDeletion(
        msg`Event deleted: ${plural(result.retractedAssertions, { one: '# value removed', other: '# values removed' })}, ${plural(result.recomputedRecordIds.length, { one: '# record updated', other: '# records updated' })}, ${plural(result.hiddenFactIds.length, { one: '# fact hidden', other: '# facts hidden' })}.`,
      );
    } catch (error) {
      if (error instanceof RetainerApiError && error.code === 'record_deleted') {
        await finishDeletion(msg`The event has been deleted.`);
      } else {
        const uncertain =
          !(error instanceof RetainerApiError) || error.status === 408 || error.status >= 500;
        setRecovery({
          uncertain,
          error: true,
          text: uncertain
            ? msg`The event may have been deleted.`
            : recordWriteFailure(error, msg`Couldn’t delete the event. Try again.`),
        });
      }
    } finally {
      setBusy(false);
    }
  }
  async function checkStatus() {
    if (busy) return;
    setBusy(true);
    try {
      const current = await api.event(id);
      if (current.id !== id) {
        setRecovery({
          uncertain: true,
          error: true,
          text: msg`The original event is no longer available.`,
        });
      } else {
        setRecovery({
          uncertain: false,
          error: false,
          text: msg`The event still exists. You can try deleting it again.`,
        });
      }
    } catch (error) {
      if (error instanceof RetainerApiError && error.code === 'record_deleted') {
        await finishDeletion(msg`The event has been deleted.`);
      } else {
        setRecovery({
          uncertain: true,
          error: true,
          text: msg`Couldn’t check the event. Try again.`,
        });
      }
    } finally {
      setBusy(false);
    }
  }
  if (deletedMessage)
    return (
      <Page title={t`Event deleted`}>
        <Notice>{i18n._(deletedMessage)}</Notice>
      </Page>
    );
  const r = query.data;
  if (!r?.event)
    return (
      <Page title={t`Event`}>
        {failedToLoad(query) ? (
          <QueryError
            error={query.error}
            title={t`Couldn’t load this event`}
            retry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        ) : r ? (
          <Notice error>
            <Trans>This record is not an event.</Trans>
          </Notice>
        ) : (
          <Notice>
            <Trans>Loading event…</Trans>
          </Notice>
        )}
      </Page>
    );
  const e = r.event;
  const title = eventTitle(e, t`Untitled event`);
  const type = objectByName(schema, r.object);
  const summaryField = type?.fields.find((field) => field.coreRole === 'summary');
  // Title and summary show above; the type's other fields are listed here.
  const others = (type?.fields ?? []).filter((f) => !f.coreRole && !isInverseRelation(f));
  return (
    <Page
      eyebrow={classLabel(type, i18n) ?? r.object}
      eyebrowLink={{ to: '/o/$object', params: { object: r.object } }}
      onEyebrow={backToList}
      title={<bdi>{title}</bdi>}
      icon={<ObjectIcon name={r.object} objectClass="event" />}
      avatar={<RecordAvatar id={r.id} name={title} object={r.object} objectClass="event" large />}
      description={
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <bdi>{type?.labelSingular ?? r.object}</bdi>{' '}
          {e.channel ? (
            <span className="inline-flex items-baseline gap-2">
              <span aria-hidden>
                <Trans>·</Trans>
              </span>{' '}
              <bdi>
                <Trans>Source:</Trans> <bdi>{eventChannelLabel(e.channel, i18n)}</bdi>
              </bdi>
            </span>
          ) : null}{' '}
          <span className="inline-flex items-baseline gap-2">
            <span aria-hidden>
              <Trans>·</Trans>
            </span>{' '}
            <EventTime at={e.occurredAt} />
          </span>
        </span>
      }
      actions={
        <>
          <Button asChild variant="ghost" size="small" touch>
            <Link to="/r/$id" params={{ id: r.id }}>
              {canWrite && !e.source ? t`Edit fields` : t`Open as record`}
            </Link>
          </Button>
          {canWrite ? (
            <>
              <Button
                ref={desktopDelete}
                touch
                className="hidden sm:inline-flex"
                onClick={() => setConfirm(true)}
              >
                <Trans>Delete event</Trans>
              </Button>
              <Menu
                align="end"
                label={t`Event actions`}
                trigger={
                  <Button
                    ref={eventMenu}
                    size="icon"
                    touch
                    aria-label={t`Event actions`}
                    className="sm:hidden"
                  >
                    <Ellipsis size={16} />
                  </Button>
                }
              >
                <MenuAction destructive onSelect={() => setConfirm(true)}>
                  <Trans>Delete event</Trans>
                </MenuAction>
              </Menu>
            </>
          ) : null}
        </>
      }
    >
      <DeveloperFacts record={r} object={type} />
      <Panel title={t`Summary`}>
        <Stack>
          {e.summary ? (
            summaryField?.settings.format === 'markdown' ? (
              <fields.text.Display field={summaryField} value={e.summary} renderMarkdown />
            ) : (
              <EntryText>{e.summary}</EntryText>
            )
          ) : (
            <Muted>
              <Trans>No summary</Trans>
            </Muted>
          )}
          <ActorMark actor={r.createdBy} />
        </Stack>
      </Panel>
      <Panel title={t`Details`}>
        <EventDetailsView id={r.id} event={e} editable={canWrite} />
      </Panel>
      {others.length ? (
        <Panel title={t`Fields`}>
          <PropertyList>
            {others.map((f) => {
              const Display = fields[f.type].Display;
              return (
                <Property
                  key={f.name}
                  label={f.label}
                  apiName={apiName(f.name)}
                  descriptionLine={agentDescription(f.description)}
                >
                  <Display
                    field={f}
                    value={r.fields[f.name]}
                    references={r.relationReferences}
                    members={r.members}
                    renderMarkdown={f.settings.format === 'markdown'}
                  />
                </Property>
              );
            })}
          </PropertyList>
        </Panel>
      ) : null}
      <MemoryTabs key={r.id} record={r} nav={nav} />
      <Dialog
        open={confirm}
        onOpenChange={(open) => {
          if (!busy) setConfirm(open);
        }}
        title={e.linkedInSync ? t`Delete this LinkedIn conversation?` : t`Delete this event?`}
        closeDisabled={busy}
        showClose={false}
        layout="compact"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const trigger = eventMenu.current?.getClientRects().length
            ? eventMenu.current
            : desktopDelete.current;
          trigger?.focus();
        }}
        description={
          <>
            <span dir="auto" className="mb-3 block font-medium wrap-anywhere text-foreground">
              {title}
            </span>
            {e.linkedInSync
              ? t`This deletes every message of the conversation and stops it from syncing from Companion again. Values it added to other records are removed. You can’t undo this.`
              : t`Deleting this event removes its contributions to linked records. Facts without another source will be hidden.`}
          </>
        }
      >
        {recovery ? <Notice error={recovery.error}>{i18n._(recovery.text)}</Notice> : null}
        <div className="flex flex-wrap justify-between gap-2">
          <Button
            ref={safe}
            touch
            onClick={() => setConfirm(false)}
            disabled={busy}
            shortcut={DISMISS_SHORTCUT}
          >
            <Trans>Close</Trans>
          </Button>
          {recovery?.uncertain ? (
            <Button touch variant="primary" disabled={busy} onClick={() => void checkStatus()}>
              {busy ? t`Checking…` : t`Check status`}
            </Button>
          ) : (
            <Button touch variant="destructive" disabled={busy} onClick={() => void remove()}>
              {busy ? t`Deleting…` : t`Delete event`}
            </Button>
          )}
        </div>
      </Dialog>
    </Page>
  );
}
