import { isInverseRelation } from '@retainer/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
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
import { SUBMIT_SHORTCUT } from '../../ui/keyboard.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { DeveloperFacts, useAgentDescription, useApiName } from '../developer.js';
import { MemoryTabs, useMemoryNav } from '../records/record-memory.js';
import { useRecord } from '../records/record-view.js';
import { classLabel, eventTitle, failedToLoad, objectByName, QueryError } from '../state.js';
import { EventDetailsView } from './event-details.js';

/**
 * One event (`GET /v1/events/:id`): its type, time, channel, participants and
 * `about` records, its other fields, then its comments, the claims citing it
 * and the history of its fields.
 */
export function EventPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const { session, schema } = useWorkspace(),
    client = useQueryClient(),
    nav = useMemoryNav(),
    apiName = useApiName(),
    agentDescription = useAgentDescription();
  // The record read: it carries the tab counts, and the sheet shares its cache.
  const query = useRecord(id);
  const [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(''),
    [deleted, setDeleted] = useState(false);
  const canWrite = canMutate(session);
  usePageShortcuts(
    canWrite && query.data?.event && !deleted
      ? { label: 'Event', entries: [['Post a comment in Comments', SUBMIT_SHORTCUT]] }
      : undefined,
  );
  async function remove() {
    setBusy(true);
    try {
      const result = await api.deleteEvent(id);
      setMessage(
        `Event deleted: ${result.retractedAssertions} assertions retracted, ${result.recomputedRecordIds.length} records recomputed, ${result.hiddenFactIds.length} facts hidden.`,
      );
      setDeleted(true);
      setConfirm(false);
      client.removeQueries({ queryKey: [session.workspace.id, 'record', id] });
      await client.invalidateQueries({ queryKey: [session.workspace.id] });
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (deleted)
    return (
      <Page title="Event deleted">
        <Notice>{message}</Notice>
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
  const type = objectByName(schema, r.object);
  const summaryField = type?.fields.find((field) => field.coreRole === 'summary');
  // Title and summary show above; the type's other fields are listed here.
  const others = (type?.fields ?? []).filter((f) => !f.coreRole && !isInverseRelation(f));
  return (
    <Page
      eyebrow={classLabel(type) ?? r.object}
      eyebrowLink={{ to: '/o/$object', params: { object: r.object } }}
      title={eventTitle(e)}
      icon={<ObjectIcon name={r.object} objectClass="event" />}
      avatar={
        <RecordAvatar id={r.id} name={eventTitle(e)} object={r.object} objectClass="event" large />
      }
      description={[
        type?.labelSingular ?? r.object,
        e.channel ? `Source: ${e.channel}` : null,
        new Date(e.occurredAt).toLocaleString(),
      ]
        .filter(Boolean)
        .join(' · ')}
      actions={
        <>
          <Button asChild variant="ghost" size="small">
            <Link to="/r/$id" params={{ id: r.id }}>
              {canWrite && !e.source ? 'Edit fields' : 'Open as record'}
            </Link>
          </Button>
          {canWrite ? <Button onClick={() => setConfirm(true)}>Delete event</Button> : null}
        </>
      }
    >
      {message ? <Notice>{message}</Notice> : null}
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
        description={
          e.linkedInSync
            ? 'This deletes every message of the conversation and stops it from syncing from Companion again. You cannot undo this. The values it recorded are retracted and affected records recomputed.'
            : 'The values it recorded are retracted and affected records recomputed. Facts with no other live sources are hidden.'
        }
      >
        <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
          Delete event
        </Button>
      </Dialog>
    </Page>
  );
}
