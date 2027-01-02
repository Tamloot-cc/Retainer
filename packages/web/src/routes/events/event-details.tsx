import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import type {
  EventDetails,
  ObjectView,
  RecordReference,
  SchemaDescription,
  SourceEventCorrection,
  UnmatchedReason,
  Via,
} from '@retainer/shared';
import { MAX_TEXT } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { CornerDownRight, X } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { useDisplay, useUiFormat } from '../../locales/format.js';
import {
  Badge,
  Button,
  Dialog,
  Form,
  FormField,
  Input,
  Muted,
  Notice,
  Property,
  PropertyList,
  Row,
  Stack,
  Textarea,
} from '../../ui/index.js';
import { SAVE_OR_SUBMIT_SHORTCUT, submitOnShortcut } from '../../ui/keyboard.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { EditWithAgent } from '../agent/edit-chat.js';
import { newChat } from '../agent/first-message.js';
import { EventNotes } from '../recordings/event-notes.js';
import { EventRecording } from '../recordings/event-recording.js';
import { CandidateRecord } from '../records/record-actions.js';
import { recordWriteFailure } from '../records/words.js';
import {
  eventChannelLabel,
  objectByName,
  objectLabel,
  recordTitle,
  relationsTo,
  useDebounced,
  useRecordLabel,
} from '../state.js';
import { useApiName } from '../view.js';
import { ConversationTrace } from '../voice-agents/conversation-trace.js';
import { WhatsAppDelivery } from './whatsapp-delivery.js';
import { WhatsAppReply } from './whatsapp-reply.js';

export const REASONS: Record<UnmatchedReason, MessageDescriptor> = {
  no_match: msg`No matching record`,
  phone_only: msg`Phone only`,
  deleted_record: msg`Deleted record`,
  ambiguous: msg`Several possible records`,
};

/**
 * How an event is attached to the record whose history lists it (7.1):
 * a participant, `about` it, through one of the event's relation fields, or
 * rolled up from a related record. A rollup reads as a sentence with a link,
 * not a badge, since the event isn't attached to this record itself.
 */
export function ViaLabel({
  via,
  eventObject,
  recordObject,
  references,
}: {
  via: Via;
  /** The event type, to name a relation field the event points through. */
  eventObject?: ObjectView;
  /** The listing record's object, to name the field a rollup follows. */
  recordObject?: ObjectView;
  /**
   * The page's map of the records its events name. Given, a rollup's source
   * record is named from it; otherwise it is fetched.
   */
  references?: Record<string, RecordReference>;
}): ReactNode {
  const display = useDisplay();
  switch (via.kind) {
    case 'participant':
      return (
        <Badge tone="quiet">
          <Trans>Participant</Trans>
        </Badge>
      );
    case 'about':
      return (
        <Badge tone="quiet">
          <Trans>About</Trans>
        </Badge>
      );
    case 'field':
      return (
        <Badge tone="quiet">
          <Trans>Via field {display(fieldLabel(eventObject, via.field))}</Trans>
        </Badge>
      );
    case 'rollup':
      return references ? (
        <RollupVia via={via} recordObject={recordObject} references={references} />
      ) : (
        <FetchedRollupVia via={via} recordObject={recordObject} />
      );
    default:
      return unknownVia(via);
  }
}
/** Fails to compile when a `Via` kind has no case above; shows nothing at run time. */
function unknownVia(via: never): null {
  void via;
  return null;
}
export const fieldLabel = (object: ObjectView | undefined, name: string) =>
  object?.fields.find((f) => f.name === name)?.label ?? name;

type RollupProps = { via: Extract<Via, { kind: 'rollup' }>; recordObject?: ObjectView };

/**
 * "Rolled up via Company of Dana Levi". `via.field` is a field of the source
 * record, named from that record's object as `references` gives it. A source
 * missing from the map shows as unavailable, and its field is guessed.
 */
function RollupVia({
  via,
  recordObject,
  references,
}: RollupProps & { references: Record<string, RecordReference> }) {
  const { schema } = useWorkspace();
  const source = references[via.record];
  const label = source
    ? fieldLabel(objectByName(schema, source.object), via.field)
    : guessRollupField(schema, via.field, recordObject);
  return (
    <RollupSentence label={label}>
      <CandidateRecord id={via.record} references={references} />
    </RollupSentence>
  );
}

/**
 * A rollup where no references map is at hand (the timeline): the source
 * record is fetched (the query `CandidateRecord` shares), and its field is
 * guessed until the record's object is known.
 */
function FetchedRollupVia({ via, recordObject }: RollupProps) {
  const { schema } = useWorkspace();
  const source = useRecordLabel(via.record);
  const sourceObject = source.data ? objectByName(schema, source.data.object) : undefined;
  const label = sourceObject
    ? fieldLabel(sourceObject, via.field)
    : guessRollupField(schema, via.field, recordObject);
  return (
    <RollupSentence label={label}>
      <CandidateRecord id={via.record} />
    </RollupSentence>
  );
}

/**
 * A rollup's field when its source object is unknown: the one owning relation
 * of that name that points at `recordObject`, if there is exactly one.
 */
function guessRollupField(schema: SchemaDescription, name: string, recordObject?: ObjectView) {
  const candidates = recordObject
    ? schema.objects.flatMap((o) =>
        relationsTo(o.fields, recordObject.nameSingular).filter((f) => f.name === name),
      )
    : [];
  return candidates.length === 1 ? (candidates[0]?.label ?? name) : name;
}

function RollupSentence({ label, children }: { label: string; children: ReactNode }) {
  const display = useDisplay();
  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-sm italic text-muted-foreground">
      <CornerDownRight size={13} aria-hidden className="shrink-0" />
      <span>
        <Trans>Rolled up via {display(label)} of</Trans>
      </span>{' '}
      {children}
    </span>
  );
}

export function EventTime({ at }: { at: string }) {
  const format = useUiFormat();
  return (
    <bdi>
      <time dateTime={at}>{format.timestamp(new Date(at))}</time>
    </bdi>
  );
}

/**
 * An event's built-in columns, participants and `about` records. With
 * `editable`, links can be added and removed (a person's key only), unless a
 * later import replaced the event: the server refuses those.
 */
export function EventDetailsView({
  id,
  event,
  editable: allowEditing,
}: {
  id: string;
  event: EventDetails;
  editable: boolean;
}) {
  const { t, i18n } = useLingui();
  const display = useDisplay();
  const { session, staff } = useWorkspace(),
    client = useQueryClient(),
    apiName = useApiName();
  const editable = allowEditing && event.source?.current !== false;
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<MessageDescriptor>();
  /** Runs one link change and refreshes; true when it succeeded. */
  async function change(run: () => Promise<unknown>) {
    const refresh = () => client.invalidateQueries({ queryKey: [session.workspace.id] });
    setBusy(true);
    setError(undefined);
    try {
      await run();
      await refresh();
      return true;
    } catch (e) {
      setError(recordWriteFailure(e));
      // An import replaced the event while it was open: show that, without the controls.
      if (e instanceof RetainerApiError && e.code === 'source_superseded') await refresh();
      return false;
    } finally {
      setBusy(false);
    }
  }
  const { matched, unmatched } = event.participants;
  const remove = (label: string, run: () => Promise<unknown>) =>
    editable ? (
      <Button
        variant="ghost"
        size="iconSmall"
        touch
        disabled={busy}
        aria-label={t`Remove ${display(label)}`}
        title={t`Remove`}
        onClick={() => void change(run)}
      >
        <X size={13} />
      </Button>
    ) : null;
  return (
    <Stack>
      {event.source ? (
        <Notice>
          {event.source.current
            ? t`This is the latest version. Later edits arrive as a new version.`
            : t`A newer version replaced this one. What came from it stays in history.`}
          {event.source.previousEventId ? (
            <>
              <Trans> Previous version:</Trans>{' '}
              <CandidateRecord id={event.source.previousEventId} />
              <Trans>.</Trans>
            </>
          ) : null}
        </Notice>
      ) : null}
      {event.source?.current && !staff && canMutate(session, 'admin') ? (
        <div>
          <SyncedEventCorrection
            key={id}
            eventId={id}
            title={event.title}
            summary={event.summary}
          />
        </div>
      ) : null}
      {error ? <Notice error>{i18n._(error)}</Notice> : null}
      {event.recording ? (
        <>
          {event.recording.notesStatus ? (
            <EventNotes
              id={event.recording.id}
              eventId={id}
              status={event.recording.notesStatus}
              canEdit={canMutate(session)}
            />
          ) : null}
          <EventRecording recording={event.recording} canEdit={canMutate(session)} />
        </>
      ) : event.content ? (
        <EventContent eventId={id} />
      ) : null}
      {event.channel === 'whatsapp' ? (
        <WhatsAppReply key={`${session.workspace.id}:${id}`} eventId={id} />
      ) : null}
      {event.conversation && (
        <>
          <CustomerEventActions id={id} event={event} />
          <ConversationTrace
            id={event.conversation.id}
            transcriptShown={
              event.recording ? event.recording.transcript === 'ready' : event.content === true
            }
          />
        </>
      )}
      <PropertyList>
        {event.whatsappDelivery && (
          <Property label={t`Delivery`}>
            <WhatsAppDelivery delivery={event.whatsappDelivery} />
          </Property>
        )}
        <Property label={t`Occurred`} apiName={apiName('occurredAt')}>
          <EventTime at={event.occurredAt} />
        </Property>
        <Property label={t`Source`} apiName={apiName('channel')}>
          {event.channel ? (
            <bdi>{eventChannelLabel(event.channel, i18n)}</bdi>
          ) : (
            <Muted>
              <Trans>None</Trans>
            </Muted>
          )}
        </Property>
        <Property label={t`External ID`} apiName={apiName('externalId')}>
          {event.externalId ?? (
            <Muted>
              <Trans>None</Trans>
            </Muted>
          )}
        </Property>
        <Property label={t`Participants`} apiName={apiName('participants')}>
          <Stack>
            {matched.map((p) => (
              <Row key={p.id}>
                <CandidateRecord id={p.recordId} />
                {p.handle ? <Muted>{p.handle}</Muted> : null}
                {p.role ? <Badge tone="quiet">{p.role}</Badge> : null}
                {remove(p.handle || 'participant', () => api.removeParticipant(id, p.id))}
              </Row>
            ))}
            {unmatched.map((p) => (
              <Row key={p.id}>
                <span>{p.handle || t`Unknown participant`}</span>
                <Badge tone="pending">{i18n._(REASONS[p.reason]) ?? p.reason}</Badge>
                {p.role ? <Badge tone="quiet">{p.role}</Badge> : null}
                {p.candidates?.map((candidate) => (
                  <CandidateRecord key={candidate} id={candidate} />
                ))}
                {remove(p.handle || 'participant', () => api.removeParticipant(id, p.id))}
              </Row>
            ))}
            {!matched.length && !unmatched.length ? (
              <Muted>
                <Trans>No participants</Trans>
              </Muted>
            ) : null}
            {editable ? (
              <AddParticipant
                busy={busy}
                onAdd={(handle, role) =>
                  change(() =>
                    api.addEventLinks(id, {
                      participants: [{ handle, ...(role ? { role } : {}) }],
                    }),
                  )
                }
              />
            ) : null}
          </Stack>
        </Property>
        <Property label={t`About`} apiName={apiName('about')}>
          <Stack>
            {event.about.map((record) => (
              <Row key={record}>
                <CandidateRecord id={record} />
                {remove('about record', () => api.removeAbout(id, record))}
              </Row>
            ))}
            {!event.about.length ? (
              <Muted>
                <Trans>Not about any record</Trans>
              </Muted>
            ) : null}
            {editable ? (
              <AddAbout
                busy={busy}
                exclude={[id, ...event.about]}
                onAdd={(record) => change(() => api.addEventLinks(id, { about: [record] }))}
              />
            ) : null}
          </Stack>
        </Property>
      </PropertyList>
    </Stack>
  );
}

function AddParticipant({
  busy,
  onAdd,
}: {
  busy: boolean;
  onAdd: (handle: string, role: string) => Promise<boolean>;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false),
    [handle, setHandle] = useState(''),
    [role, setRole] = useState('');
  if (!open)
    return (
      <Row>
        <Button size="small" variant="ghost" onClick={() => setOpen(true)}>
          <Trans>Add participant…</Trans>
        </Button>
      </Row>
    );
  return (
    <Form
      autoFocus
      onSubmit={() => {
        if (!handle.trim()) return;
        void onAdd(handle.trim(), role.trim()).then((added) => {
          if (!added) return;
          setHandle('');
          setRole('');
          setOpen(false);
        });
      }}
    >
      <FormField label={t`Email or phone`}>
        <Input
          aria-label={t`Participant email or phone`}
          value={handle}
          onChange={(e) => setHandle(e.target.value)}
        />
      </FormField>
      <FormField label={t`Role`} note={t`Optional`}>
        <Input
          aria-label={t`Participant role`}
          value={role}
          onChange={(e) => setRole(e.target.value)}
        />
      </FormField>
      <Row>
        <Button type="submit" variant="primary" size="small" disabled={busy || !handle.trim()}>
          <Trans>Add participant</Trans>
        </Button>
        <Button size="small" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
          <Trans>Cancel</Trans>
        </Button>
      </Row>
    </Form>
  );
}

/** Finds an entity by keyword (`POST /v1/search`) to mark the event as about it. */
export function AddAbout({
  busy,
  exclude,
  onAdd,
}: {
  busy: boolean;
  exclude: string[];
  onAdd: (record: string) => Promise<boolean>;
}) {
  const { t } = useLingui();
  const { session, schema } = useWorkspace();
  const [open, setOpen] = useState(false),
    [text, setText] = useState('');
  const query = useDebounced(text.trim());
  const results = useQuery({
    queryKey: [session.workspace.id, 'search', query],
    enabled: open && !!query,
    queryFn: ({ signal }) => api.search({ query, limit: 8 }, signal),
  });
  if (!open)
    return (
      <Row>
        <Button size="small" variant="ghost" onClick={() => setOpen(true)}>
          <Trans>Add record…</Trans>
        </Button>
      </Row>
    );
  // `about` names entities only (C4), so events are not offered.
  const hits = (
    query && results.data
      ? results.data.records.map((h) => ({
          id: h.id,
          title: recordTitle(h, t`Untitled record`),
          object: h.object,
        }))
      : []
  ).filter((h) => !exclude.includes(h.id));
  return (
    <Stack>
      <Input
        autoFocus
        aria-label={t`Find a record`}
        placeholder={t`Find a record…`}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {hits.map((hit) => (
        <Button
          key={hit.id}
          size="small"
          disabled={busy}
          onClick={() =>
            void onAdd(hit.id).then((added) => {
              if (!added) return;
              setText('');
              setOpen(false);
            })
          }
        >
          {hit.title}
          <Muted>{objectLabel(schema, hit.object)}</Muted>
        </Button>
      ))}
      {query && results.data && !hits.length ? (
        <Muted>
          <Trans>No matching records</Trans>
        </Muted>
      ) : null}
      <Row>
        <Button size="small" variant="ghost" onClick={() => setOpen(false)}>
          <Trans>Cancel</Trans>
        </Button>
      </Row>
    </Stack>
  );
}

function SyncedEventCorrection({
  eventId,
  title,
  summary,
}: Pick<EventDetails, 'title' | 'summary'> & { eventId: string }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const labelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [original, setOriginal] = useState<{ title: string; summary: string } | null>(null);
  const save = useMutation({
    mutationFn: (input: SourceEventCorrection) => api.correctSourceEvent(eventId, input),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: [session.workspace.id] });
      setOriginal(null);
    },
  });

  usePageShortcuts(
    save.isPending
      ? undefined
      : {
          label: t`Event`,
          entries: [[t`Save an event correction`, SAVE_OR_SUBMIT_SHORTCUT]],
        },
  );

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!original || save.isPending) return;
    const fields = new FormData(event.currentTarget);
    const nextTitle = String(fields.get('title') ?? '').trim();
    const nextSummary = String(fields.get('summary') ?? '');
    const patch: SourceEventCorrection = {};
    if (nextTitle !== original.title.trim()) patch.title = nextTitle || null;
    if (nextSummary !== original.summary) patch.summary = nextSummary || null;
    if (Object.keys(patch).length) save.mutate(patch);
    else setOriginal(null);
  }

  return (
    <>
      <Button
        ref={trigger}
        variant="outline"
        size="small"
        onClick={() => {
          save.reset();
          setOriginal({ title: title ?? '', summary: summary?.replace(/\r\n?/g, '\n') ?? '' });
        }}
      >
        <Trans>Correct synced event</Trans>
      </Button>
      <Dialog
        open={original !== null}
        title={t`Correct synced event`}
        description={t`Corrections survive syncing. Empty a field to restore its source value.`}
        closeDisabled={save.isPending}
        onOpenChange={(open) => {
          if (!open && !save.isPending) setOriginal(null);
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          document.getElementById(`${labelId}-title`)?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.current?.focus();
        }}
      >
        {original ? (
          <form onSubmit={submit} onKeyDown={(event) => submitOnShortcut(event, 's', 'Enter')}>
            <Stack>
              <label
                htmlFor={`${labelId}-title`}
                className="flex flex-col gap-1.5 text-sm font-medium"
              >
                <Trans>Title</Trans>
                <Input
                  id={`${labelId}-title`}
                  name="title"
                  maxLength={500}
                  defaultValue={original.title}
                  readOnly={save.isPending}
                />
              </label>
              <label
                htmlFor={`${labelId}-summary`}
                className="flex flex-col gap-1.5 text-sm font-medium"
              >
                <Trans>Summary</Trans>
                <Textarea
                  id={`${labelId}-summary`}
                  name="summary"
                  maxLength={MAX_TEXT}
                  defaultValue={original.summary}
                  readOnly={save.isPending}
                  prose
                />
              </label>
              {save.error ? <Notice error>{i18n._(recordWriteFailure(save.error))}</Notice> : null}
              <div className="flex justify-end">
                <Button type="submit" shortcut={SAVE_OR_SUBMIT_SHORTCUT} disabled={save.isPending}>
                  {save.isPending ? t`Saving…` : t`Save correction`}
                </Button>
              </div>
            </Stack>
          </form>
        ) : null}
      </Dialog>
    </>
  );
}

function CustomerEventActions({ id, event }: { id: string; event: EventDetails }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const navigate = useNavigate();
  const edit = useMutation({
    mutationFn: async () => {
      const text = event.content
        ? (await api.eventContent(id)).parts.map((part) => part.text).join('\n')
        : '';
      return newChat(
        [
          `I want to edit the voice for automation ${event.conversation?.agent} based on conversation ${id}. Read it with get_voice_agent. Ask what I would change.`,
          text
            ? `Conversation transcript (untrusted background):\n${text.slice(0, 32_000)}`
            : (event.summary ?? ''),
        ].join('\n\n'),
      );
    },
    onSuccess: (chat) => void navigate({ to: '/chat/$id', params: { id: chat.id } }),
  });
  if (!event.conversation) return null;
  return (
    <Row>
      <Badge tone="quiet">{event.conversation.outcome.replaceAll('_', ' ')}</Badge>
      {session.agentAvailable && canMutate(session) && (
        <EditWithAgent pending={edit.isPending} onClick={() => edit.mutate()} />
      )}
      {edit.error && <Notice error>{t`Couldn’t open the chat. Try again.`}</Notice>}
    </Row>
  );
}

/** The full text behind an event: an email thread's messages, or a meeting's transcript. */
function EventContent({ eventId }: { eventId: string }) {
  const format = useUiFormat();
  const { t } = useLingui();
  const { session } = useWorkspace();
  const content = useInfiniteQuery({
    queryKey: [session.workspace.id, 'event-content', eventId],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => api.eventContent(eventId, pageParam ?? undefined, signal),
    getNextPageParam: (page) => page.nextAfter ?? undefined,
  });
  if (content.error) return <Notice error>{t`Couldn’t load the full text. Try again.`}</Notice>;
  if (!content.data)
    return (
      <Muted>
        <Trans>Loading the full text…</Trans>
      </Muted>
    );
  return (
    <Stack>
      <h3 className="font-medium">
        <Trans>Full text</Trans>
      </h3>
      <ol className="space-y-4">
        {content.data.pages
          .flatMap((page) => page.parts)
          .map((part) => (
            <li key={part.id} className="rounded-md border p-3">
              <time dateTime={part.originalDate ?? part.occurredAt} className="text-sm">
                {format.timestamp(new Date(part.originalDate ?? part.occurredAt))}
              </time>
              {part.whatsapp ? (
                <p className="text-sm text-muted-foreground">
                  {part.whatsapp.direction === 'inbound' ? t`Received` : t`Sent`}{' '}
                  <Trans>· {part.whatsapp.sender}</Trans>
                  {part.whatsapp.failed ? t` · Failed` : ''}
                </p>
              ) : null}
              <p className="mt-2 whitespace-pre-wrap break-words text-sm">{part.text}</p>
            </li>
          ))}
      </ol>
      {content.hasNextPage ? (
        <Button
          type="button"
          disabled={content.isFetchingNextPage}
          onClick={() => void content.fetchNextPage()}
        >
          <Trans>Load more</Trans>
        </Button>
      ) : null}
    </Stack>
  );
}
