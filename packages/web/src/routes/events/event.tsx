import { RetainerApiError } from '@retainer/sdk';
import { isInverseRelation, WHATSAPP_TEMPLATE_CHANNEL } from '@retainer/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { Ellipsis } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { fields } from '../../fields/index.js';
import { ActorBadge } from '../../provenance/index.js';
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
} from '../../ui/index.js';
import { DISMISS_SHORTCUT, SUBMIT_SHORTCUT } from '../../ui/keyboard.js';
import { Menu, MenuAction } from '../../ui/menu.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { DeveloperFacts, useAgentDescription, useApiName } from '../developer.js';
import { MemoryTabs, useMemoryNav } from '../records/record-memory.js';
import { useRecord } from '../records/record-view.js';
import { classLabel, eventTitle, failedToLoad, objectByName, QueryError } from '../state.js';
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
  const { session, schema } = useWorkspace(),
    client = useQueryClient(),
    nav = useMemoryNav(),
    apiName = useApiName(),
    agentDescription = useAgentDescription();
  // The record read: it carries the tab counts, and the sheet shares its cache.
  const query = useRecord(id);
  const [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false),
    [deletedMessage, setDeletedMessage] = useState('');
  const [recovery, setRecovery] = useState<{ text: string; uncertain: boolean; error: boolean }>();
  const safe = useRef<HTMLButtonElement>(null);
  const desktopDelete = useRef<HTMLButtonElement>(null);
  const eventMenu = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirm && !busy && recovery) safe.current?.focus();
  }, [confirm, busy, recovery]);
  const canWrite = canMutate(session);
  usePageShortcuts(
    canWrite && query.data?.event && !deletedMessage
      ? { label: 'Event', entries: [['Post a comment in Comments', SUBMIT_SHORTCUT]] }
      : undefined,
  );
  async function finishDeletion(text: string) {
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
        `Event deleted: ${result.retractedAssertions} assertions retracted, ${result.recomputedRecordIds.length} records recomputed, ${result.hiddenFactIds.length} facts hidden.`,
      );
    } catch (error) {
      if (error instanceof RetainerApiError && error.code === 'record_deleted') {
        await finishDeletion('The event has been deleted.');
      } else {
        const uncertain =
          !(error instanceof RetainerApiError) || error.status === 408 || error.status >= 500;
        setRecovery({
          uncertain,
          error: true,
          text: uncertain
            ? 'We couldn’t confirm whether the event was deleted.'
            : (error as Error).message,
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
          text: 'The original event is no longer available.',
        });
      } else {
        setRecovery({
          uncertain: false,
          error: false,
          text: 'The event still exists. You can try deleting it again.',
        });
      }
    } catch (error) {
      if (error instanceof RetainerApiError && error.code === 'record_deleted') {
        await finishDeletion('The event has been deleted.');
      } else {
        setRecovery({
          uncertain: true,
          error: true,
          text: 'We couldn’t check the event. Check your connection and try again.',
        });
      }
    } finally {
      setBusy(false);
    }
  }
  if (deletedMessage)
    return (
      <Page title="Event deleted">
        <Notice>{deletedMessage}</Notice>
      </Page>
    );
  const r = query.data;
  if (!r?.event)
    return (
      <Page title="Event">
        {failedToLoad(query) ? (
          <QueryError
            error={query.error}
            title="Couldn’t load this event"
            retry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        ) : r ? (
          <Notice error>This record is not an event.</Notice>
        ) : (
          <Notice>Loading event…</Notice>
        )}
      </Page>
    );
  const e = r.event;
  const title = eventTitle(e);
  const type = objectByName(schema, r.object);
  const summaryField = type?.fields.find((field) => field.coreRole === 'summary');
  // Title and summary show above; the type's other fields are listed here.
  const others = (type?.fields ?? []).filter((f) => !f.coreRole && !isInverseRelation(f));
  return (
    <Page
      eyebrow={classLabel(type) ?? r.object}
      eyebrowLink={{ to: '/o/$object', params: { object: r.object } }}
      title={<bdi>{title}</bdi>}
      icon={<ObjectIcon name={r.object} objectClass="event" />}
      avatar={<RecordAvatar id={r.id} name={title} object={r.object} objectClass="event" large />}
      description={
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <bdi>{type?.labelSingular ?? r.object}</bdi>{' '}
          {e.channel ? (
            <span className="inline-flex items-baseline gap-2">
              <span aria-hidden>·</span>{' '}
              <bdi>
                Source:{' '}
                <bdi>{e.channel === WHATSAPP_TEMPLATE_CHANNEL ? 'WhatsApp' : e.channel}</bdi>
              </bdi>
            </span>
          ) : null}{' '}
          <span className="inline-flex items-baseline gap-2">
            <span aria-hidden>·</span> <EventTime at={e.occurredAt} />
          </span>
        </span>
      }
      actions={
        <>
          <Button asChild variant="ghost" size="small" touch>
            <Link to="/r/$id" params={{ id: r.id }}>
              {canWrite && !e.source ? 'Edit fields' : 'Open as record'}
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
                Delete event
              </Button>
              <Menu
                align="end"
                label="Event actions"
                trigger={
                  <Button
                    ref={eventMenu}
                    size="icon"
                    touch
                    aria-label="Event actions"
                    className="sm:hidden"
                  >
                    <Ellipsis size={16} />
                  </Button>
                }
              >
                <MenuAction destructive onSelect={() => setConfirm(true)}>
                  Delete event
                </MenuAction>
              </Menu>
            </>
          ) : null}
        </>
      }
    >
      <DeveloperFacts record={r} object={type} />
      <Panel title="Summary">
        <Stack>
          {e.summary ? (
            summaryField?.settings.format === 'markdown' ? (
              <fields.text.Display field={summaryField} value={e.summary} renderMarkdown />
            ) : (
              <EntryText>{e.summary}</EntryText>
            )
          ) : (
            <Muted>No summary</Muted>
          )}
          <ActorBadge actor={r.createdBy} />
        </Stack>
      </Panel>
      <Panel title="Details">
        <EventDetailsView id={r.id} event={e} editable={canWrite} />
      </Panel>
      {others.length ? (
        <Panel title="Fields">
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
        title={e.linkedInSync ? 'Delete this LinkedIn conversation?' : 'Delete this event?'}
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
              ? 'This deletes every message of the conversation and stops it from syncing from Companion again. You cannot undo this. The values it recorded are retracted and affected records recomputed.'
              : 'Deleting this event removes its contributions to linked records. Facts without another source will be hidden.'}
          </>
        }
      >
        {recovery ? <Notice error={recovery.error}>{recovery.text}</Notice> : null}
        <div className="flex flex-wrap justify-between gap-2">
          <Button
            ref={safe}
            touch
            onClick={() => setConfirm(false)}
            disabled={busy}
            shortcut={DISMISS_SHORTCUT}
          >
            Close
          </Button>
          {recovery?.uncertain ? (
            <Button touch variant="primary" disabled={busy} onClick={() => void checkStatus()}>
              {busy ? 'Checking…' : 'Check status'}
            </Button>
          ) : (
            <Button touch variant="destructive" disabled={busy} onClick={() => void remove()}>
              {busy ? 'Deleting…' : 'Delete event'}
            </Button>
          )}
        </div>
      </Dialog>
    </Page>
  );
}
