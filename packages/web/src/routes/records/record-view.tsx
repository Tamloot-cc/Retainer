import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import type { AssertionView, FieldView, ObjectView, PresentedRecord } from '@retainer/shared';
import {
  FieldValueError,
  isIdSet,
  isInverseRelation,
  isPolymorphic,
  validateFieldValue,
} from '@retainer/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { FileText, History, Maximize2, Pencil } from 'lucide-react';
import { type ReactNode, useCallback, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { FieldPicker, pickerFor } from '../../fields/common.js';
import { primaryCopyValue } from '../../fields/copy-value.js';
import { fields } from '../../fields/index.js';
import { useDisplay, useUiFormat } from '../../locales/format.js';
import { AssertionSource, SourcedValue } from '../../provenance/index.js';
import {
  ActionGroup,
  Badge,
  Button,
  CopyButton,
  Dialog,
  Muted,
  Notice,
  ObjectLink,
  Panel,
  PanelBody,
  Property,
  PropertyEditor,
  PropertyList,
  RecordAvatar,
  RecordLink,
  Row,
  Section,
  Sheet,
  Stack,
} from '../../ui/index.js';
import { DISMISS_SHORTCUT, SAVE_OR_SUBMIT_SHORTCUT, SUBMIT_SHORTCUT } from '../../ui/keyboard.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { RecordAgents } from '../agents/record-agents.js';
import { CalendarEntryDetails, calendarDate } from '../calendars/record-calendar.js';
import { useRememberCommand } from '../command-recents.js';
import { EventDetailsView } from '../events/event-details.js';
import { ExtensionRecordButtons } from '../extensions/record-buttons.js';
import { JobRecordButtons, RecordJobs } from '../jobs/record-start.js';
import { RecordPages } from '../pages/record-pages.js';
import { RecordSubmissions } from '../pages/submissions.js';
import {
  classLabel,
  failedToLoad,
  objectByName,
  QueryError,
  recordSheetReturnFocus,
  recordTitle,
  relationsTo,
} from '../state.js';
import { AgentFacts, useAgentDescription, useAgentView, useApiName, useSimple } from '../view.js';
import { RecordActions } from './actions.js';
import { type MemoryNav, type MemoryState, MemoryTabs, pointsAt } from './record-memory.js';
import { RecordSummary, recordSummary } from './record-summary.js';
import { fieldValueHint, recordStatus, recordWriteFailure } from './words.js';
import { isWritable } from './write-model.js';

function AssertionCard({ assertion }: { assertion: AssertionView }) {
  const { i18n } = useLingui();
  const agentView = useAgentView();
  const { schema } = useWorkspace();
  const field = objectByName(schema, assertion.object)?.fields.find(
    (f) => f.name === assertion.field,
  );
  const Display = field ? fields[field.type].Display : null;
  return (
    <Panel>
      <Stack>
        <Row>
          <Badge tone={assertion.status === 'active' ? 'quiet' : 'neutral'}>
            {recordStatus(assertion.status, i18n, agentView)}
          </Badge>
          <RecordLink id={assertion.recordId}>
            {recordTitle({ label: assertion.recordLabel })}
          </RecordLink>
          <Muted>{field?.label ?? assertion.field}</Muted>
        </Row>
        {field && Display ? (
          <Display
            field={field}
            value={assertion.value}
            references={assertion.relationReferences}
            members={assertion.members}
          />
        ) : (
          <Muted>
            <Trans>Field unavailable</Trans>
          </Muted>
        )}
        <AssertionSource assertion={assertion} />
      </Stack>
    </Panel>
  );
}

export function useRecord(id: string) {
  const { session } = useWorkspace();
  return useQuery({
    queryKey: [session.workspace.id, 'record', id],
    queryFn: ({ signal }) =>
      api.record(id, ['provenance', 'relationReferences', 'memberReferences', 'counts'], signal),
  });
}

/**
 * Polymorphic relations that may point at records of `object`, with the
 * object each belongs to. They have no field on this side, so a record finds
 * what links to it by filtering on them.
 */
export function polymorphicLinksTo(objects: ObjectView[], object: string) {
  return objects.flatMap((o) =>
    relationsTo(o.fields, object)
      .filter((f) => isPolymorphic(f) && f.isFilterable)
      .map((field) => ({ object: o, field })),
  );
}

/** A record opened from a list, in a sheet over it. */
export function RecordSheet({
  id,
  onClose,
  readOnly = false,
  calendarBlocking,
}: {
  id: string;
  onClose: () => void;
  readOnly?: boolean;
  calendarBlocking?: string;
}) {
  const { t, i18n } = useLingui();
  const format = useUiFormat();
  const simple = useSimple();
  const { schema, session } = useWorkspace();
  const record = useRecord(id);
  // The tab belongs to one record; opening another row starts it fresh.
  const [memory, setMemory] = useState<{ id: string } & MemoryState>({ id });
  const nav = memory.id === id ? memory : { id };
  const [extensionReport, setExtensionReport] = useState<{ id: string; message: ReactNode }>();
  const reportExtension = useCallback(
    (message: ReactNode) => setExtensionReport({ id, message }),
    [id],
  );
  const r = record.data;
  const object = r ? objectByName(schema, r.object) : undefined;
  const summary = r ? recordSummary(r, object, i18n) : [];
  return (
    <Sheet
      onClose={onClose}
      getReturnFocus={(opener) => recordSheetReturnFocus(id, opener)}
      eyebrow={simple ? object?.labelSingular : classLabel(object, i18n)}
      title={
        r ? recordTitle(r, t`Untitled record`) : t({ message: 'Record', context: 'CRM entry' })
      }
      avatar={
        r ? (
          <RecordAvatar
            id={r.id}
            name={recordTitle(r, t`Untitled record`)}
            object={r.object}
            objectClass={object?.class}
            large
          />
        ) : undefined
      }
      subtitle={
        r && summary.length ? (
          <RecordSummary record={r} items={summary} />
        ) : r?.upcoming?.[0] ? (
          <>
            <Trans>Next: </Trans>
            <bdi>{r.upcoming[0].title}</bdi>, <bdi>{calendarDate(r.upcoming[0], format)}</bdi>
          </>
        ) : r ? (
          t`Updated ${format.timestamp(new Date(r.updatedAt))}`
        ) : undefined
      }
      description={
        simple
          ? readOnly || r?.calendar?.managed || !canMutate(session)
            ? t`Record details`
            : t`Select a value to edit it.`
          : readOnly || r?.calendar?.managed
            ? t`Calendar entry details`
            : t`Record details. Click a value to edit it.`
      }
      actions={
        <>
          {r && !readOnly ? <RecordActions record={r} requestedId={id} onGone={onClose} /> : null}
          <Button asChild variant="ghost" size="icon" tooltip={t`Open full page`} touch>
            <Link to="/r/$id" params={{ id: r?.id ?? id }} aria-label={t`Open full page`}>
              <Maximize2 size={15} />
            </Link>
          </Button>
        </>
      }
    >
      {calendarBlocking ? <Notice>{calendarBlocking}</Notice> : null}
      {r && !readOnly ? (
        <ActionGroup stack>
          <ExtensionRecordButtons object={r.object} recordId={r.id} onReport={reportExtension} />
          <JobRecordButtons object={r.object} recordId={r.id} />
        </ActionGroup>
      ) : null}
      {extensionReport?.id === id ? (
        <Notice onDismiss={() => setExtensionReport(undefined)}>{extensionReport.message}</Notice>
      ) : null}
      {r ? (
        <RecordView
          key={r.id}
          record={r}
          requestedId={id}
          readOnly={readOnly}
          nav={{ ...nav, set: (change) => setMemory({ ...nav, ...change }) }}
        />
      ) : failedToLoad(record) ? (
        <QueryError
          error={record.error}
          title={t`Couldn’t load this record`}
          retry={() => void record.refetch()}
          retrying={record.isFetching}
        />
      ) : (
        <Notice>
          <Trans>Loading record…</Trans>
        </Notice>
      )}
    </Sheet>
  );
}

/** A record's fields, relations and memory, shared by the record page and the sheet. */
export function RecordView({
  record: r,
  requestedId,
  readOnly = false,
  pagePane,
  nav,
}: {
  record: PresentedRecord;
  requestedId: string;
  readOnly?: boolean;
  pagePane?: 'details' | 'activity';
  nav: MemoryNav;
}) {
  const { t, i18n } = useLingui();
  const { session, schema } = useWorkspace(),
    apiName = useApiName(),
    agentDescription = useAgentDescription();
  useRememberCommand('record', r.id);
  const simple = useSimple();
  const [allDetails, setAllDetails] = useState(false);
  const [history, setHistory] = useState<FieldView | null>(null);
  const rid = r.id;
  const object = objectByName(schema, r.object),
    canLink = !readOnly && canMutate(session) && !r.calendar?.managed,
    // An import owns its event's fields, but people and agents can add links to it.
    canWrite = canLink && !r.event?.source;
  const calendarSummary = !!r.calendar && (readOnly || r.calendar.managed);
  const own =
    object?.fields.filter((f) => !isInverseRelation(f) && (!r.calendar || f.name !== 'source')) ??
    [];
  const inverse = object?.fields.filter(isInverseRelation) ?? [];
  usePageShortcuts(
    !readOnly && canMutate(session)
      ? {
          label: r.event ? t`Event` : t({ message: 'Record', context: 'CRM entry' }),
          entries: [
            [t`Post a comment in Comments`, SUBMIT_SHORTCUT],
            ...(canWrite && own.some(isWritable)
              ? [[t`Save field edit`, SAVE_OR_SUBMIT_SHORTCUT] as const]
              : []),
          ],
        }
      : undefined,
  );
  const incoming = polymorphicLinksTo(schema.objects, r.object);
  const entity = !r.event && !r.calendar;
  const collapseDetails = simple && entity && !allDetails;
  const emptyField = (field: FieldView) =>
    field.name !== object?.labelField &&
    fields[field.type].isEmpty(r.fields[field.name]) &&
    !r.provenance?.[field.name]?.pendingAssertionIds?.length;
  const timeline = useRef<HTMLDivElement>(null);
  return (
    <>
      {r.id !== requestedId ? (
        <Notice>
          <Trans>This record was merged. You’re viewing the surviving record.</Trans>
        </Notice>
      ) : null}
      <div
        className={
          pagePane
            ? 'grid min-h-0 flex-1 grid-cols-1 grid-rows-1 @[46rem]/record:grid-cols-[var(--profile-width)_minmax(0,1fr)]'
            : '@container'
        }
      >
        {!pagePane && entity && !nav.first ? (
          <button
            type="button"
            className="mb-4 text-sm text-accent hover:underline pointer-coarse:min-h-11"
            onClick={() => {
              timeline.current?.scrollIntoView();
              timeline.current?.focus({ preventScroll: true });
            }}
          >
            <Trans>Jump to activity ↓</Trans>
          </button>
        ) : null}
        <div className={pagePane ? 'contents' : 'flex min-w-0 flex-col gap-5'}>
          <div
            className={
              pagePane
                ? `${pagePane === 'details' ? 'flex' : 'hidden'} min-w-0 flex-col gap-4 overflow-y-auto px-4 pb-5 [scrollbar-width:thin] @[46rem]/record:flex @[46rem]/record:border-e @[46rem]/record:border-border @[46rem]/record:px-5 [&>section>h3]:min-h-11 [&>section>h3]:border-b [&>section>h3]:border-border [&>section>h3]:text-sm [&>section>h3]:font-medium [&>section>h3]:text-foreground`
                : 'flex min-w-0 flex-col gap-5'
            }
          >
            <AgentFacts record={r} object={object} />
            {r.event ? (
              <Section title={t`Event`}>
                <EventDetailsView id={r.id} event={r.event} editable={canLink} />
              </Section>
            ) : null}
            {r.calendar ? <CalendarEntryDetails entry={r} showSummary={calendarSummary} /> : null}
            {!calendarSummary ? (
              <Section title={simple && entity ? t`Details` : t`Fields`}>
                <PropertyList>
                  {own.map((f) => (
                    <FieldProperty
                      key={f.name}
                      record={r}
                      field={f}
                      apiName={apiName(f.name)}
                      editable={canWrite && isWritable(f)}
                      onHistory={() => setHistory(f)}
                      hidden={collapseDetails && emptyField(f)}
                    />
                  ))}
                </PropertyList>
                {simple && entity && own.some(emptyField) && (
                  <Button
                    touch
                    variant="ghost"
                    className="self-start"
                    aria-expanded={allDetails}
                    onClick={() => setAllDetails(!allDetails)}
                  >
                    {allDetails ? t`Hide empty details` : t`Show all details`}
                  </Button>
                )}
              </Section>
            ) : null}
            {inverse.length || incoming.length ? (
              <Section title={simple && entity ? t`Linked records` : t`Relations`}>
                <PropertyList>
                  {inverse.map((f) => {
                    const Display = fields[f.type].Display;
                    const value = r.fields[f.name];
                    const related = Array.isArray(value) ? value.slice(0, 5) : [];
                    const linkedObject = f.settings.targetObject && f.settings.inverseField;
                    return (
                      <Property
                        key={f.name}
                        label={f.label}
                        apiName={apiName(f.name)}
                        descriptionLine={agentDescription(f.description)}
                      >
                        <div className="flex flex-col items-start gap-1">
                          {related.length || !linkedObject ? (
                            <Display field={f} value={related} references={r.relationReferences} />
                          ) : null}
                          {f.settings.targetObject && f.settings.inverseField ? (
                            <ObjectLink
                              object={f.settings.targetObject}
                              filter={JSON.stringify({
                                // The other side holds this record: as its value, or in its set.
                                [f.settings.inverseField]: pointsAt(f, rid),
                              })}
                            >
                              <Trans>
                                View all <bdi>{f.label}</bdi>
                              </Trans>
                            </ObjectLink>
                          ) : null}
                        </div>
                      </Property>
                    );
                  })}
                  {incoming.map(({ object: o, field: f }) => (
                    <Property
                      key={`${o.nameSingular}.${f.name}`}
                      label={`${o.labelSingular} → ${f.label}`}
                    >
                      <ObjectLink
                        object={o.nameSingular}
                        filter={JSON.stringify({ [f.name]: pointsAt(f, rid) })}
                      >
                        <Trans>
                          View <bdi>{o.labelPlural}</bdi> linking here
                        </Trans>
                      </ObjectLink>
                    </Property>
                  ))}
                </PropertyList>
              </Section>
            ) : null}
            {entity ? <RecordAgents recordId={r.id} /> : null}
            {entity ? <RecordJobs recordId={r.id} /> : null}
            <RecordPages recordId={r.id} />
            <RecordSubmissions recordId={r.id} />
          </div>
          <div
            ref={timeline}
            tabIndex={-1}
            className={
              pagePane
                ? `${pagePane === 'activity' ? 'block' : 'hidden'} min-w-0 min-h-0 @[46rem]/record:block`
                : nav.first
                  ? 'order-first min-w-0 scroll-mt-12 outline-none'
                  : 'min-w-0 scroll-mt-12 outline-none'
            }
          >
            <MemoryTabs record={r} nav={nav} fill={!!pagePane} />
          </div>
        </div>
      </div>
      {history ? (
        <FieldHistoryDialog recordId={rid} field={history} onClose={() => setHistory(null)} />
      ) : null}
    </>
  );
}

/**
 * Every claim on one field of a record: who made it, from which source, and
 * which one won. From the sheet's History button and a cell's right-click menu.
 */
export function FieldHistoryDialog({
  recordId,
  field,
  onClose,
}: {
  recordId: string;
  field: Pick<FieldView, 'name' | 'label'>;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const isolate = useDisplay();
  const { session } = useWorkspace();
  const [cursor, setCursor] = useState<string>();
  const hist = useQuery({
    queryKey: [session.workspace.id, 'assertions', recordId, field.name, cursor],
    queryFn: ({ signal }) => api.assertions(recordId, { field: field.name, cursor, signal }),
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t`History of ${isolate(field.label)}`}
    >
      <Stack>
        {hist.error ? (
          <QueryError error={hist.error} title={t`Couldn’t load record history`} />
        ) : null}
        {hist.isPending ? (
          <Notice>
            <Trans>Loading history…</Trans>
          </Notice>
        ) : null}
        {hist.data?.items.map((a) => (
          <AssertionCard key={a.id} assertion={a} />
        ))}
        {hist.data && !hist.data.items.length ? (
          <Muted>
            <Trans>No history for this field</Trans>
          </Muted>
        ) : null}
        <Row>
          {cursor ? (
            <Button onClick={() => setCursor(undefined)}>
              <Trans>First page</Trans>
            </Button>
          ) : null}
          {hist.data?.nextCursor ? (
            <Button onClick={() => setCursor(hist.data?.nextCursor ?? undefined)}>
              <Trans>Next page of history</Trans>
            </Button>
          ) : null}
        </Row>
      </Stack>
    </Dialog>
  );
}

/** One field: its value with provenance, edited in place when clicked. */
export function FieldProperty({
  record,
  field,
  apiName,
  editable,
  onHistory,
  hidden = false,
}: {
  record: PresentedRecord;
  field: FieldView;
  apiName?: string;
  editable: boolean;
  onHistory: () => void;
  hidden?: boolean;
}) {
  const { t, i18n } = useLingui();
  const isolate = useDisplay();
  const { session } = useWorkspace();
  const simple = useSimple();
  const descriptionLine = useAgentDescription()(field.description);
  const [editing, setEditing] = useState(false);
  const [keepShown, setKeepShown] = useState(false);
  const [markdownOverride, setMarkdownOverride] = useState<boolean>();
  const value = record.fields[field.name];
  const canRenderMarkdown = field.type === 'text' && typeof value === 'string' && value !== '';
  const markdown = canRenderMarkdown && (markdownOverride ?? field.settings.format === 'markdown');
  const editButton = useRef<HTMLButtonElement>(null);
  const Display = fields[field.type].Display;
  const copyValue = primaryCopyValue(field.type, value);
  function done(outside = false) {
    // Commit the close first, so the Edit button exists to take focus back;
    // after a click elsewhere, also one made while the save was in flight,
    // focus stays where the click put it.
    flushSync(() => {
      setKeepShown(!outside);
      setEditing(false);
    });
    if (!outside && document.activeElement === document.body) editButton.current?.focus();
  }
  return (
    <Property
      hidden={hidden && !editing && !keepShown}
      label={field.label}
      description={field.description}
      apiName={apiName}
      descriptionLine={descriptionLine}
      onEdit={editable ? () => setEditing(true) : undefined}
      editor={editing ? <InlineEditor record={record} field={field} onDone={done} /> : null}
      actions={
        <>
          {copyValue ? (
            <CopyButton label={t`Copy ${isolate(field.label)}`} value={copyValue} iconOnly />
          ) : null}
          {canRenderMarkdown ? (
            <Button
              variant="ghost"
              size="iconSmall"
              touch
              aria-label={
                markdown
                  ? t`Show plain text for ${isolate(field.label)}`
                  : t`Render Markdown for ${isolate(field.label)}`
              }
              title={markdown ? t`Show plain text` : t`Render Markdown`}
              aria-pressed={markdown}
              onClick={() => setMarkdownOverride(!markdown)}
            >
              <FileText size={13} />
            </Button>
          ) : null}
          {editable ? (
            <Button
              ref={editButton}
              variant="ghost"
              size="iconSmall"
              touch
              aria-label={t`Edit ${isolate(field.label)}`}
              title={t`Edit`}
              tooltipSide="right"
              tooltipSideOffset={32}
              onClick={() => setEditing(true)}
              onBlur={() => setKeepShown(false)}
            >
              <Pencil size={13} />
            </Button>
          ) : null}
          {!simple && (
            <Button
              variant="ghost"
              size="iconSmall"
              touch
              aria-label={t`History of ${isolate(field.label)}`}
              title={t`History`}
              onClick={onHistory}
            >
              <History size={13} />
            </Button>
          )}
        </>
      }
    >
      <SourcedValue
        field={field}
        provenance={record.provenance?.[field.name]}
        viewer={session.actor}
        block={markdown}
      >
        <Display
          field={field}
          value={value}
          references={record.relationReferences}
          members={record.members}
          renderMarkdown={markdown}
        />
      </SourcedValue>
    </Property>
  );
}

/**
 * Whether a draft holds the value already stored. A set compares as members
 * in ID order, as the server keeps it; the order they were picked in is not
 * a change.
 */
export function sameValue(field: FieldView, draft: unknown, current: unknown) {
  const shape = (v: unknown) =>
    isIdSet(field) && Array.isArray(v) ? [...new Set(v)].sort() : (v ?? null);
  return JSON.stringify(shape(draft)) === JSON.stringify(shape(current));
}

/**
 * Saves one field with the record's `updatedAt` as the precondition. A stale
 * write keeps the draft open beside the latest value; retrying is explicit.
 *
 * Fields chosen from a list open on the list: one choice saves on the pick,
 * several when the list is left (a click outside, Enter with nothing
 * highlighted, or ⌘/Ctrl+Enter). Other fields open a small form. Either way a
 * click outside saves a changed draft, and Escape drops it. `onDone` is told
 * whether a click outside closed the editor, so focus can stay where it went.
 */
export function InlineEditor({
  record,
  field,
  onDone,
}: {
  record: PresentedRecord;
  field: FieldView;
  onDone: (outside?: boolean) => void;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace(),
    client = useQueryClient();
  const current = record.fields[field.name] ?? null;
  const [draft, setDraft] = useState<unknown>(current),
    [error, setError] = useState<MessageDescriptor | null>(null),
    [saving, setBusy] = useState(false),
    [uploading, setUploading] = useState(false),
    [stale, setStale] = useState(false);
  const busy = saving || uploading;
  const { Input, Display } = fields[field.type];
  const picker = pickerFor(field);
  // Wait only for the record (the next save's precondition); the rest of the
  // workspace, including the list behind a sheet, refreshes in the background.
  async function refresh() {
    void client.invalidateQueries({
      queryKey: [session.workspace.id],
      predicate: (q) => q.queryKey[1] !== 'record',
    });
    await client.invalidateQueries({ queryKey: [session.workspace.id, 'record'] });
  }
  async function save(next: unknown = draft, outside = false) {
    if (busy) return;
    // Nothing to write: leave without adding to the field's history.
    if (sameValue(field, next, current)) return onDone(outside);
    setBusy(true);
    try {
      const value = validateFieldValue(field, next);
      const result = await api.patchRecord(record.id, {
        values: { [field.name]: value },
        expectedUpdatedAt: record.updatedAt,
      });
      await refresh();
      if (result.fields[field.name] !== 'applied') {
        setError(msg`Saved to history; the current value was not replaced.`);
      } else onDone(outside);
    } catch (e) {
      if (e instanceof RetainerApiError && e.status === 412) {
        setStale(true);
        setError(
          msg`This record changed. Your draft is preserved below. Compare it with the current value before retrying.`,
        );
        await refresh();
      } else
        setError(e instanceof FieldValueError ? fieldValueHint(field.type) : recordWriteFailure(e));
    } finally {
      setBusy(false);
    }
  }
  const problems =
    error || stale ? (
      <>
        {error ? <Notice error>{i18n._(error)}</Notice> : null}
        {stale ? (
          <Panel title={t`Current value`}>
            <Display
              field={field}
              value={current}
              references={record.relationReferences}
              members={record.members}
            />
          </Panel>
        ) : null}
      </>
    ) : null;
  const saveLabel = busy ? t`Saving…` : stale ? t`Retry with latest version` : t`Save`;
  return (
    <PropertyEditor
      kind={picker ? 'picker' : 'form'}
      busy={busy}
      onSave={() => void save()}
      onCancel={() => {
        if (!busy) onDone();
      }}
      onOutside={() => {
        if (busy) return;
        // While the editor shows a problem (a stale write, a write kept only
        // in history, a rejected value), clicking away leaves it: only an
        // explicit Save or Retry writes again.
        if (error || stale) onDone(true);
        else void save(draft, true);
      }}
      footerStart={
        !picker && field.isNullable ? (
          <Button size="small" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>
            <Trans>Clear</Trans>
          </Button>
        ) : null
      }
      footer={
        // A list saves by being picked from; it shows a button only to retry.
        picker && !stale ? null : (
          <>
            {picker ? null : (
              <Button
                size="small"
                variant="ghost"
                disabled={busy}
                shortcut={DISMISS_SHORTCUT}
                onClick={() => onDone()}
              >
                <Trans>Cancel</Trans>
              </Button>
            )}
            <Button
              type="submit"
              variant="primary"
              size="small"
              disabled={busy}
              shortcut={SAVE_OR_SUBMIT_SHORTCUT}
            >
              {saveLabel}
            </Button>
          </>
        )
      }
    >
      {picker ? (
        <>
          {problems ? <PanelBody>{problems}</PanelBody> : null}
          <FieldPicker
            field={field}
            value={draft}
            references={record.relationReferences}
            members={record.members}
            onChange={(next) => {
              // One save at a time: a pick while one is in flight would show
              // as chosen but never be written.
              if (busy) return;
              setDraft(next);
              if (picker === 'one') void save(next);
            }}
          />
        </>
      ) : (
        <>
          {problems}
          <Input
            onBusyChange={setUploading}
            field={field}
            value={draft}
            references={record.relationReferences}
            members={record.members}
            onChange={setDraft}
          />
        </>
      )}
    </PropertyEditor>
  );
}
