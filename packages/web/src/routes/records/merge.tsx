import { Trans, useLingui } from '@lingui/react/macro';
import type { MergeSuggestion, PresentedRecord, RecordReference } from '@retainer/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { fields } from '../../fields/index.js';
import { isolate } from '../../locales/format.js';
import {
  Badge,
  Button,
  Dialog,
  Input,
  Muted,
  Notice,
  RecordAvatar,
  RecordLink,
  RelativeTime,
  Row,
  SelectMenu,
  Stack,
} from '../../ui/index.js';
import {
  ReviewCard,
  ReviewCardBody,
  ReviewCardFooter,
  ReviewCardHeader,
  ReviewIcon,
  ReviewPair,
} from '../../ui/review.js';
import { useSimple } from '../developer.js';
import {
  objectByName,
  QueryError,
  recordTitle as title,
  useDebounced,
  useReport,
} from '../state.js';
import { useRecord } from './record-view.js';
import { recordWriteFailure } from './words.js';
import { defaultSurvivor, type MergeChoice, mergeRows, mergeValues } from './write-model.js';

/**
 * Compares two records of one object and merges one into the other. The
 * older record survives automatically. The person picks which value stays
 * where both have a value; undecided fields follow the server's
 * rules. The dialog's idempotency key makes a retried merge safe.
 */
export function MergeDialog({
  ids,
  suggestion,
  onClose,
}: {
  ids: [string, string];
  /** The suggestion this merge answers, which can also be dismissed here. */
  suggestion?: string;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const { session, schema } = useWorkspace(),
    client = useQueryClient(),
    report = useReport();
  const first = useRecord(ids[0]),
    second = useRecord(ids[1]);
  const [choices, setChoices] = useState<Record<string, MergeChoice>>({}),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [key] = useState(() => crypto.randomUUID());
  const a = first.data,
    b = second.data;
  const loadError = first.error ?? second.error;
  const same = a && b && a.id === b.id;
  const keep = a && b ? defaultSurvivor(a, b) : undefined;
  const away = keep && (keep === a ? b : a);
  const object = objectByName(schema, keep?.object);
  const rows = object && keep && away ? mergeRows(object, keep, away) : [];

  async function finish(message: ReactNode) {
    report(message);
    onClose();
    await client.invalidateQueries({ queryKey: [session.workspace.id] });
  }
  async function merge() {
    if (!keep || !away || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.mergeRecords(
        keep.id,
        { recordId: away.id, values: mergeValues(rows, choices) },
        key,
      );
      await finish(
        result.merged ? (
          <>
            <Trans>Merged {title(away)} into </Trans>
            <RecordLink id={result.id}>{title(result.record)}</RecordLink>.
          </>
        ) : (
          <>
            <Trans>{title(away)} was already merged into </Trans>
            <RecordLink id={result.id}>{title(result.record)}</RecordLink>.
          </>
        ),
      );
    } catch (e) {
      setError(i18n._(recordWriteFailure(e)));
    } finally {
      setBusy(false);
    }
  }
  async function dismiss() {
    if (!suggestion || busy) return;
    setBusy(true);
    try {
      await api.dismissMergeSuggestion(suggestion);
      await finish('Suggestion dismissed. These records won’t be suggested again.');
    } catch (e) {
      setError(i18n._(recordWriteFailure(e)));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={t`Merge duplicate records`}
      description={t`The older record is kept, combining values, facts, events, history and links from both records. Choose which values to keep below. Existing links still work. A merge cannot be undone.`}
    >
      <Stack>
        {error ? <Notice error>{error}</Notice> : null}
        {loadError ? (
          <QueryError error={loadError} title={t`Couldn’t load records to merge`} />
        ) : null}
        {!loadError && (!a || !b) ? (
          <Notice>
            <Trans>Loading records…</Trans>
          </Notice>
        ) : null}
        {same ? (
          <Notice>
            <Trans>These are already one record.</Trans>
          </Notice>
        ) : null}
        {keep && away && !same ? (
          <>
            {rows.length ? (
              <div className="min-w-0 space-y-3">
                {rows.map((row) => {
                  const Display = fields[row.field.type].Display;
                  return (
                    <section
                      key={row.field.name}
                      aria-label={row.field.label}
                      className="min-w-0 rounded-lg border border-border"
                    >
                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
                        <h3 className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
                          {row.field.label}
                        </h3>
                        {row.conflict ? (
                          <SelectMenu
                            label={t`Value for ${row.field.label}`}
                            size="small"
                            value={choices[row.field.name] ?? 'auto'}
                            options={[
                              {
                                value: 'auto',
                                label: row.combined ? t`Combine both` : t`Newest wins`,
                              },
                              { value: 'keep', label: t`Older record’s` },
                              { value: 'merge', label: t`Newer record’s` },
                            ]}
                            onChange={(next) =>
                              setChoices((c) => ({
                                ...c,
                                [row.field.name]: next as MergeChoice,
                              }))
                            }
                          />
                        ) : (
                          <Muted>
                            <Trans>Keeps the only value</Trans>
                          </Muted>
                        )}
                      </div>
                      <div className="grid min-w-0 sm:grid-cols-2">
                        <div className="min-w-0 space-y-2 p-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere] [&_a]:whitespace-normal [&_a]:[overflow-wrap:anywhere]">
                          <p className="text-xs text-muted-foreground">
                            <Trans>Older record</Trans>
                          </p>
                          <Display
                            field={row.field}
                            value={row.keep}
                            references={keep.relationReferences}
                            members={keep.members}
                          />
                        </div>
                        <div className="min-w-0 space-y-2 border-t border-border p-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere] sm:border-s sm:border-t-0 [&_a]:whitespace-normal [&_a]:[overflow-wrap:anywhere]">
                          <p className="text-xs text-muted-foreground">
                            <Trans>Newer record</Trans>
                          </p>
                          <Display
                            field={row.field}
                            value={row.merge}
                            references={away.relationReferences}
                            members={away.members}
                          />
                        </div>
                      </div>
                    </section>
                  );
                })}
              </div>
            ) : (
              <Muted>
                <Trans>The two records hold the same values.</Trans>
              </Muted>
            )}
            {rows.some((r) => r.conflict) ? (
              <Muted>
                <Trans>
                  “Newest wins” keeps the value observed last, unless a person or integration set
                  the other one. Lists of emails, phones and links are combined.
                </Trans>
              </Muted>
            ) : null}
          </>
        ) : null}
        <Row>
          <Button
            variant="destructive"
            disabled={busy || !keep || !away || !!same}
            onClick={() => void merge()}
          >
            {busy ? t`Merging…` : t`Merge records`}
          </Button>
          {suggestion ? (
            <Button disabled={busy} onClick={() => void dismiss()}>
              <Trans>Not duplicates</Trans>
            </Button>
          ) : null}
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
        </Row>
      </Stack>
    </Dialog>
  );
}

function SuggestedRecord({ record }: { record: RecordReference | undefined }) {
  return record ? (
    <RecordLink
      id={record.id}
      wrap
      avatar={<RecordAvatar id={record.id} name={title(record)} object={record.object} />}
    >
      {title(record)}
    </RecordLink>
  ) : (
    <Muted>
      <Trans>Record unavailable</Trans>
    </Muted>
  );
}

/** One suggested pair in the review inbox. */
export function MergeSuggestionCard({ suggestion }: { suggestion: MergeSuggestion }) {
  const { t, i18n } = useLingui();
  const { session, schema } = useWorkspace();
  const [open, setOpen] = useState(false);
  const records = suggestion.recordIds.map((id) => suggestion.records.find((r) => r.id === id));
  const object = objectByName(schema, records[0]?.object);
  const simple = useSimple();
  const names = new Intl.ListFormat(i18n.locale).format(
    records.map((r) => (r ? isolate(title(r)) : t`unavailable record`)),
  );
  const heading = simple
    ? t`Possible duplicate`
    : object
      ? t`Possibly the same ${isolate(object.labelSingular)}`
      : t`Possibly the same record`;
  return (
    <ReviewCard>
      <ReviewCardHeader
        leading={<ReviewIcon icon={Copy} />}
        title={heading}
        meta={
          <span>
            <Trans>Suggested </Trans>
            <RelativeTime at={suggestion.createdAt} />
          </span>
        }
        status={<Badge tone="pending">{suggestion.reason}</Badge>}
      />
      <ReviewCardBody>
        <ReviewPair
          left={<SuggestedRecord record={records[0]} />}
          right={<SuggestedRecord record={records[1]} />}
        />
      </ReviewCardBody>
      {canMutate(session) ? (
        <ReviewCardFooter>
          <Button
            variant="primary"
            aria-label={simple ? t`Compare ${names}` : t`Compare and merge ${names}`}
            onClick={() => setOpen(true)}
          >
            {simple ? t`Compare` : t`Compare and merge`}
          </Button>
        </ReviewCardFooter>
      ) : null}
      {open ? (
        <MergeDialog
          ids={suggestion.recordIds}
          suggestion={suggestion.id}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </ReviewCard>
  );
}

/** Finds another record of the same object to merge with `record`. */
export function MergePicker({ record, onClose }: { record: PresentedRecord; onClose: () => void }) {
  const { t, i18n } = useLingui();
  const { session, schema } = useWorkspace();
  const object = objectByName(schema, record.object);
  const [search, setSearch] = useState(record.label ?? ''),
    [other, setOther] = useState<string>();
  const query = useDebounced(search.trim());
  const candidates = useQuery({
    queryKey: [session.workspace.id, 'mergeCandidates', record.object, query],
    queryFn: ({ signal }) =>
      api.queryRecords(record.object, { search: query || undefined, limit: 20 }, signal),
    enabled: !other,
    placeholderData: (previous) => previous,
  });
  if (other) return <MergeDialog ids={[record.id, other]} onClose={onClose} />;
  const list = candidates.data?.records.filter((r) => r.id !== record.id) ?? [];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t`Merge a duplicate with ${title(record)}`}
      description={t`Find the other ${object ? isolate(object.labelSingular) : t`record`}. You’ll compare the two before anything changes.`}
    >
      <Stack>
        <Input
          aria-label={t`Search records`}
          autoFocus
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t`Search ${object ? isolate(object.labelPlural) : t`records`}…`}
        />
        {candidates.error ? (
          <QueryError error={candidates.error} title={t`Couldn’t load matching records`} />
        ) : null}
        {candidates.isFetching ? (
          <Notice>
            <Trans>Searching…</Trans>
          </Notice>
        ) : null}
        {list.map((r) => (
          <Button key={r.id} onClick={() => setOther(r.id)}>
            {title(r)}
          </Button>
        ))}
        {candidates.data && !list.length ? (
          <Muted>
            <Trans>No other matching records.</Trans>
          </Muted>
        ) : null}
      </Stack>
    </Dialog>
  );
}
