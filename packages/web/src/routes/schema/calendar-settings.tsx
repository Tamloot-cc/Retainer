import { Trans, useLingui } from '@lingui/react/macro';
import type { FieldView, ObjectCalendar, ObjectView } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type Ref, useId, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { membersQuery, memberText } from '../../fields/member/member.js';
import { Checkbox } from '../../ui/choice.js';
import { Button, Notice, Panel, toggleValue } from '../../ui/index.js';
import { recordWriteFailure } from '../records/words.js';

const SELECT =
  'min-w-0 rounded-md border border-input bg-background p-2 focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11 pointer-coarse:text-base';

function FieldPicker({
  label,
  value,
  fields,
  change,
  disabled,
  required = false,
  inputRef,
  describedBy,
}: {
  label: string;
  value: string;
  fields: FieldView[];
  change: (value: string) => void;
  disabled: boolean;
  required?: boolean;
  inputRef?: Ref<HTMLSelectElement>;
  describedBy?: string;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1 text-sm">
      <label htmlFor={id}>
        {label}
        {required ? <span aria-hidden="true"> *</span> : null}
      </label>
      <select
        className={`w-full ${SELECT}`}
        id={id}
        ref={inputRef}
        aria-describedby={describedBy}
        required={required}
        value={value}
        onChange={(e) => change(e.target.value)}
        disabled={disabled}
      >
        <option value="" disabled={required}>
          <Trans>None</Trans>
        </option>
        {fields.map((field) => (
          <option key={field.name} value={field.name}>
            {field.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export function CalendarSettings({ object }: { object: ObjectView }) {
  const { t, i18n } = useLingui();
  const { session, schema } = useWorkspace();
  const client = useQueryClient();
  const existing = object.calendar;
  const [draft, setDraft] = useState<ObjectCalendar>(existing ?? { start: '' });
  const [editing, setEditing] = useState(false);
  const members = useQuery({ ...membersQuery(session.workspace.id), enabled: editing });
  const memberFields = object.fields.filter((field) => field.type === 'member');
  const selected = draft.blocks
    ? 'field' in draft.blocks
      ? 'field:' + draft.blocks.field
      : 'member:' + draft.blocks.member
    : '';
  const fixed = draft.blocks && 'member' in draft.blocks ? draft.blocks.member : undefined;
  const choices = members.data ?? schema.members ?? [];
  const former =
    fixed && !choices.some(({ id }) => id === fixed)
      ? schema.members?.find(({ id }) => id === fixed)
      : undefined;
  const memberChoices = former ? [...choices, former] : choices;
  const endPicker = useRef<HTMLSelectElement>(null);
  const lengthHint = useId();
  const dates = object.fields.filter(
    (field) => field.isFilterable && ['date', 'date_time'].includes(field.type),
  );
  const start = dates.find((field) => field.name === draft.start);
  const needsLength =
    !!draft.blocks && !draft.end && !draft.duration && start?.type === 'date_time';
  const selects = object.fields.filter((field) => field.type === 'select');
  const status = selects.find((field) => field.name === draft.hide?.field);
  const duration = draft.duration;
  const writable = canMutate(session, 'schema:write');
  const save = useMutation({
    mutationFn: async (calendar: ObjectCalendar | null) => {
      const result = await api.proposeSchemaChange([
        { op: 'update_object', object: object.nameSingular, calendar },
      ]);
      if (result.status !== 'applied' && result.status !== 'unchanged')
        throw new Error('schema_change_failed');
      await client.invalidateQueries({ queryKey: [session.workspace.id] });
      setEditing(false);
    },
  });
  if (object.class === 'calendar' || !dates.length || (!existing && !writable)) return null;
  const name = (ref?: string) => object.fields.find((field) => field.name === ref)?.label;
  const durationLabel = (unit: 'minutes' | 'hours') => (unit === 'hours' ? t`Hours` : t`Minutes`);
  return (
    <Panel title={t`Calendar`}>
      {editing ? (
        <form
          className="@container flex flex-col gap-3"
          aria-label={t`Calendar`}
          onSubmit={(event) => {
            event.preventDefault();
            if (needsLength) {
              endPicker.current?.focus();
              return;
            }
            save.mutate({ ...draft, hide: draft.hide?.values.length ? draft.hide : undefined });
          }}
        >
          <div className="grid gap-3 @min-[32rem]:grid-cols-2">
            <FieldPicker
              label={t`Start`}
              required
              value={draft.start}
              fields={dates}
              disabled={save.isPending}
              change={(value) => setDraft({ ...draft, start: value, end: undefined })}
            />
            <FieldPicker
              label={t`End`}
              inputRef={endPicker}
              describedBy={needsLength ? lengthHint : undefined}
              value={draft.end ?? ''}
              fields={object.fields.filter((f) => f.type === start?.type && f.name !== draft.start)}
              disabled={!start || !!draft.duration || save.isPending}
              change={(value) => setDraft({ ...draft, end: value || undefined })}
            />
            <FieldPicker
              label={t`Duration`}
              describedBy={needsLength ? lengthHint : undefined}
              value={draft.duration?.field ?? ''}
              fields={object.fields.filter((f) => f.type === 'number')}
              disabled={!start || !!draft.end || save.isPending}
              change={(value) =>
                setDraft({
                  ...draft,
                  duration: value
                    ? { field: value, unit: draft.duration?.unit ?? 'minutes' }
                    : undefined,
                })
              }
            />
            {duration ? (
              <label className="flex flex-col gap-1 text-sm">
                <Trans>Duration unit</Trans>
                <select
                  className={SELECT}
                  value={duration.unit}
                  disabled={save.isPending}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      duration: {
                        field: duration.field,
                        unit: event.target.value === 'hours' ? 'hours' : 'minutes',
                      },
                    })
                  }
                >
                  <option value="minutes">
                    <Trans>Minutes</Trans>
                  </option>
                  <option value="hours">
                    <Trans>Hours</Trans>
                  </option>
                </select>
              </label>
            ) : null}
            <FieldPicker
              label={t`Calendar entry`}
              value={draft.entry ?? ''}
              fields={object.fields.filter((f) => f.type === 'text')}
              disabled={!start || save.isPending}
              change={(value) => setDraft({ ...draft, entry: value || undefined })}
            />
            <FieldPicker
              label={t`Status field`}
              value={draft.hide?.field ?? ''}
              fields={selects}
              disabled={!start || save.isPending}
              change={(value) =>
                setDraft({ ...draft, hide: value ? { field: value, values: [] } : undefined })
              }
            />
          </div>
          {memberFields.length || members.data?.length || draft.blocks ? (
            <label className="flex flex-col gap-1 text-sm">
              <Trans>Blocks the time of</Trans>
              <select
                className={SELECT}
                value={selected}
                disabled={save.isPending}
                onChange={(event) => {
                  const value = event.target.value;
                  setDraft({
                    ...draft,
                    blocks: value.startsWith('field:')
                      ? { field: value.slice(6) }
                      : value.startsWith('member:')
                        ? { member: value.slice(7) }
                        : undefined,
                  });
                }}
              >
                <option value="">
                  <Trans>Nobody</Trans>
                </option>
                {memberFields.map((field) => (
                  <option key={field.name} value={'field:' + field.name}>
                    {field.label}
                  </option>
                ))}
                {memberChoices.map((member) => (
                  <option
                    key={member.id}
                    value={'member:' + member.id}
                    disabled={member.status !== 'active'}
                  >
                    {memberText(member, i18n)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {needsLength ? (
            <div id={lengthHint}>
              <Notice>
                <Trans>Choose an End or Duration to block time.</Trans>
              </Notice>
            </div>
          ) : null}
          {status ? (
            <fieldset
              className="flex flex-wrap gap-3 pointer-coarse:[&>label]:min-h-11"
              disabled={save.isPending}
            >
              <legend className="mb-1 text-sm">
                <Trans>Status values to hide</Trans>
              </legend>
              <span className="w-full text-sm text-muted-foreground">
                <Trans>Hidden records do not block time.</Trans>
              </span>
              {status.settings.options?.map((option) => (
                <Checkbox
                  key={option.value}
                  label={option.label}
                  checked={draft.hide?.values.includes(option.value) ?? false}
                  onChange={() =>
                    setDraft({
                      ...draft,
                      hide: {
                        field: status.name,
                        values: toggleValue(draft.hide?.values ?? [], option.value),
                      },
                    })
                  }
                />
              ))}
            </fieldset>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="small" touch disabled={save.isPending}>
              <Trans>Save</Trans>
            </Button>
            <Button
              type="button"
              size="small"
              touch
              variant="outline"
              disabled={save.isPending}
              onClick={() => {
                setEditing(false);
                setDraft(existing ?? { start: '' });
              }}
            >
              <Trans>Cancel</Trans>
            </Button>
            {existing ? (
              <Button
                type="button"
                size="small"
                touch
                variant="outline"
                disabled={save.isPending}
                onClick={() => save.mutate(null)}
              >
                <Trans>Remove from calendar</Trans>
              </Button>
            ) : null}
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          {existing ? (
            <div className="flex flex-col gap-1">
              <span>
                <Trans>Start</Trans> · {name(existing.start)}
              </span>
              {existing.end ? (
                <span>
                  <Trans>End</Trans> · {name(existing.end)}
                </span>
              ) : null}
              {existing.duration ? (
                <span>
                  <Trans>Duration</Trans> · {name(existing.duration.field)} (
                  {durationLabel(existing.duration.unit)})
                </span>
              ) : null}
              {existing.entry ? (
                <span>
                  <Trans>Calendar entry</Trans> · {name(existing.entry)}
                </span>
              ) : null}
              {existing.blocks ? (
                <span>
                  <Trans>Blocks the time of</Trans> ·{' '}
                  {'field' in existing.blocks
                    ? name(existing.blocks.field)
                    : (schema.members?.find(
                        (member) =>
                          member.id ===
                          (existing.blocks && 'member' in existing.blocks
                            ? existing.blocks.member
                            : ''),
                      )?.name ?? t`Unknown member`)}
                </span>
              ) : null}
              {existing.hide ? (
                <span>
                  <Trans>Status values to hide</Trans> · {name(existing.hide.field)} ·{' '}
                  {existing.hide.values
                    .map(
                      (value) =>
                        object.fields
                          .find((field) => field.name === existing.hide?.field)
                          ?.settings.options?.find((option) => option.value === value)?.label ??
                        value,
                    )
                    .join(', ')}
                </span>
              ) : null}
            </div>
          ) : (
            <span className="text-muted-foreground">
              <Trans>Show records on the Calendar page.</Trans>
            </span>
          )}
          {writable ? (
            <Button size="small" touch variant="outline" onClick={() => setEditing(true)}>
              {existing ? t`Edit calendar settings` : t`Show on calendar`}
            </Button>
          ) : null}
        </div>
      )}
      {save.error ? <Notice error>{i18n._(recordWriteFailure(save.error))}</Notice> : null}
    </Panel>
  );
}
