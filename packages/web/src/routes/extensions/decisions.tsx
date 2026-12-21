import { Trans, useLingui } from '@lingui/react/macro';
import { bindableField } from '@retainer/extension';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { useId, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Badge, Button, Loading, MappingDisclosure, Notice } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';
import { objectByName } from '../state.js';
import { canCreateField } from './bindings.js';
import {
  detailKey,
  type Installation,
  optionLabel,
  type Release,
  useRefreshExtensions,
} from './model.js';

export function BindingDecisions({
  installation,
  release,
  waitingOnly = false,
}: {
  installation: Installation;
  release: Release;
  waitingOnly?: boolean;
}) {
  const { t, i18n } = useLingui();
  const { schema } = useWorkspace();
  const refresh = useRefreshExtensions();
  const detail = useQuery({
    queryKey: detailKey(installation.id),
    queryFn: ({ signal }) => api.extension(installation.id, signal),
    // The list can finish polling before this detail query sees setup complete.
    refetchInterval: (query) =>
      installation.state === 'active' && query.state.data?.state === 'active' ? false : 2000,
  });

  const apply = useMutation({
    mutationFn: (
      update: Pick<Parameters<typeof api.updateExtensionBindings>[1], 'changes' | 'createPeople'>,
    ) => {
      if (!detail.data || detail.data.bindingsRevision === undefined)
        throw new Error('Refresh the destinations.');
      return api.updateExtensionBindings(installation.id, {
        releaseDigest: detail.data.releaseDigest,
        revision: detail.data.bindingsRevision,
        ...update,
      });
    },
    onSettled: async () => {
      await detail.refetch();
      await refresh();
    },
  });
  const canSuggest = release.manifest.functions.some((fn) => fn.trigger.kind === 'configure');
  const suggestions = useQuery({
    queryKey: [...detailKey(installation.id), 'suggestions', installation.generation],
    queryFn: ({ signal }) => api.extensionSuggestions(installation.id, undefined, signal),
    enabled: canSuggest,
    refetchInterval: (q) =>
      q.state.data?.status === 'queued' || q.state.data?.status === 'running' ? 3000 : false,
  });
  const suggest = useMutation({
    mutationFn: () => api.configureExtension(installation.id),
    onSuccess: () => suggestions.refetch(),
  });
  if (!detail.data)
    return detail.error ? (
      <Notice error>{<OperationFailure error={detail.error} read />}</Notice>
    ) : (
      <Loading>
        <Trans>Loading destinations…</Trans>
      </Loading>
    );
  const current = detail.data;
  const inactive = current.state !== 'active';
  const locked = inactive || apply.isPending;
  const groups =
    release.manifest.bindings?.map((binding) => {
      const dest = current.bindingChoices?.[binding.key];
      const object =
        dest?.action === 'existing'
          ? current.bindingTargets?.find((entry) => entry.name === dest.objects[0])
          : undefined;
      const objSchema = objectByName(schema, object?.name);
      const suggested = suggestions.data?.bindings?.[binding.key];
      const rows: Destination[] = [
        {
          binding: binding.key,
          label: binding.label,
          options: (current.bindingTargets ?? []).flatMap((target) => {
            const entry = objectByName(schema, target.name);
            return entry?.class === binding.class ? [{ ...target, label: entry.labelPlural }] : [];
          }),
          skipped: dest?.action === 'skip',
          mapped: object?.id,
          create: !!binding.create,
          suggested: suggested?.action === 'existing' ? suggested.objects[0] : undefined,
        },
        ...(object
          ? binding.fields.map((field) => {
              const choice =
                suggested && suggested.action !== 'skip'
                  ? suggested.fields?.[field.key]
                  : undefined;
              const currentField =
                dest?.action === 'existing' ? dest.fields?.[field.key] : undefined;
              return {
                mapped:
                  currentField?.action === 'existing'
                    ? object.fields?.find((f) => f.name === currentField.field)?.id
                    : undefined,
                binding: binding.key,
                field: field.key,
                skipped: currentField?.action === 'skip',
                label: field.label,
                create: canCreateField(binding, field),
                suggested: choice?.action === 'existing' ? choice.field : undefined,
                options: (object.fields ?? []).flatMap((target) => {
                  const entry = objSchema?.fields.find((f) => f.name === target.name);
                  return entry && bindableField(entry, field)
                    ? [{ ...target, label: entry.label }]
                    : [];
                }),
              };
            })
          : []),
      ];
      const waiting = (row: Destination) =>
        current.waiting?.some(
          (item) =>
            item.binding === binding.key &&
            (row.field === undefined
              ? item.kind === 'binding'
              : item.kind === 'field' && item.key === row.field),
        );
      return {
        label: binding.label,
        key: binding.key,
        pending: rows.filter(waiting),
        other: rows.filter((row) => !waiting(row)),
      };
    }) ?? [];
  const count = groups.reduce((total, g) => total + g.pending.length, 0);
  const configuring =
    suggestions.data?.status === 'queued' || suggestions.data?.status === 'running';
  function section(kind: 'pending' | 'other') {
    return groups.map((group) => {
      const rows = group[kind];
      if (!rows.length) return null;
      const content = rows.map((row) => (
        <DestinationRow
          key={JSON.stringify([installation.id, current.bindingsRevision, row.binding, row.field])}
          row={row}
          pending={kind === 'pending'}
          busy={locked}
          save={(value) =>
            apply.mutate({
              changes: [
                {
                  binding: row.binding,
                  field: row.field,
                  action: value === 'skip' ? 'skip' : value === 'create' ? 'create' : 'existing',
                  id: value === 'skip' || value === 'create' ? undefined : value,
                },
              ],
            })
          }
        />
      ));
      if (kind === 'pending')
        return (
          <section key={group.key} className="rounded-lg border border-border bg-card">
            <h3 className="rounded-t-lg bg-muted/40 px-4 py-2.5 font-medium">{group.label}</h3>
            {content}
          </section>
        );
      const fields = rows.filter((row) => row.field && row.mapped).length;
      const skipped = rows.filter((row) => row.skipped).length;
      const list = rows.find((row) => !row.field);
      const target = list?.options.find((option) => option.id === list.mapped)?.label;
      return (
        <div key={group.key} className="rounded-lg border border-border bg-card p-1">
          <MappingDisclosure
            label={group.label}
            summary={
              [
                target && target !== group.label ? `→ ${target}` : null,
                fields ? (fields === 1 ? t`1 field` : t`${fields} fields`) : null,
                skipped ? t`${skipped} skipped` : null,
              ]
                .filter(Boolean)
                .join(' · ') || (list?.mapped ? t`Connected` : t`Not set`)
            }
          >
            {content}
          </MappingDisclosure>
        </div>
      );
    });
  }
  return (
    <div className="max-w-3xl space-y-4 text-sm wrap-anywhere">
      {inactive ? (
        <Notice>
          {current.state === 'disabled'
            ? t`Enable this extension to change destinations.`
            : t`You can change destinations when the extension is active.`}
        </Notice>
      ) : null}
      {apply.error || suggest.error ? (
        <Notice error>{<OperationFailure error={apply.error ?? suggest.error} />}</Notice>
      ) : null}
      {count || !waitingOnly ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-medium">
            {count ? (
              <>
                <Trans>Needs review</Trans> <Badge tone="pending">{count}</Badge>
              </>
            ) : (
              <Badge tone="success">
                <Trans>No pending decisions</Trans>
              </Badge>
            )}
          </h2>
          {groups.length > 0 && canSuggest ? (
            <Button
              size="small"
              disabled={locked || suggest.isPending || configuring}
              onClick={() => suggest.mutate()}
            >
              {configuring ? t`Finding suggestions…` : t`Suggest again`}
            </Button>
          ) : null}
        </div>
      ) : null}
      {section('pending')}
      {!waitingOnly && groups.some((g) => g.other.length) ? (
        <div className="space-y-2">
          {count ? (
            <h2 className="pt-2 font-medium">
              <Trans>Other destinations</Trans>
            </h2>
          ) : null}
          {section('other')}
        </div>
      ) : null}
      {!waitingOnly && release.manifest.settings.createPeople?.options ? (
        <label className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
          {release.manifest.settings.createPeople.label}{' '}
          <select
            className={selectStyle}
            value={String(current.settings.createPeople ?? release.manifest.createPeople)}
            disabled={locked}
            onChange={(event) => {
              const policy = (['never', 'contacted_first', 'everyone'] as const).find(
                (choice) => choice === event.target.value,
              );
              if (policy) apply.mutate({ changes: [], createPeople: policy });
            }}
          >
            {release.manifest.settings.createPeople.options.map((value) => (
              <option key={value} value={value}>
                {optionLabel('createPeople', value, i18n)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </div>
  );
}
const selectStyle =
  'h-9 min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-ring disabled:opacity-50';

type Destination = {
  binding: string;
  field?: string;
  label: string;
  mapped?: string;
  suggested?: string;
  create: boolean;
  skipped: boolean;
  options: { name: string; id: string; label: string }[];
};

function DestinationRow({
  row,
  pending,
  busy,
  save,
}: {
  row: Destination;
  pending: boolean;
  busy: boolean;
  save: (value: string) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [pick, setPick] = useState<string>();
  const suggested = row.options.find((option) => option.name === row.suggested);
  const value = pick ?? row.mapped ?? suggested?.id ?? (row.create ? 'create' : '');
  const label = row.field ? row.label : t`Record list`;
  const path = [row.binding, row.field].filter(Boolean).join('.');
  const mapped = row.options.find((option) => option.id === row.mapped);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border px-4 py-3">
      <div className="flex min-w-0 flex-1 basis-36 flex-wrap items-center gap-2">
        {pending || editing ? (
          <label id={`${id}-label`} htmlFor={id}>
            {label}
            {!row.field ? (
              <span className="sr-only">
                {' '}
                <Trans>for</Trans> {row.label}
              </span>
            ) : null}
          </label>
        ) : (
          <span>{label}</span>
        )}
        {pending && suggested && value === suggested.id ? (
          <Badge>
            <Trans>Suggested</Trans>
          </Badge>
        ) : null}
      </div>
      {pending || editing ? (
        <div className="@container flex min-w-0 flex-[2_1_22rem] flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 basis-full @min-[19rem]:basis-40 items-center gap-2">
            <ArrowRight
              aria-hidden
              size={14}
              className="hidden shrink-0 text-muted-foreground sm:block"
            />
            <select
              className={`${selectStyle} w-full`}
              name={path}
              id={id}
              disabled={busy}
              value={value}
              onChange={(e) => setPick(e.target.value)}
            >
              <option value="">
                <Trans>Choose destination</Trans>
              </option>
              {row.create ? (
                <option value="create">
                  <Trans>Create</Trans> {row.label}
                </option>
              ) : null}
              {row.options.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
              {!pending && !row.skipped ? (
                <option value="skip">
                  <Trans>Stop importing</Trans>
                </option>
              ) : null}
            </select>
          </div>
          <Button
            aria-describedby={`${id}-label`}
            variant={value === 'skip' ? 'destructive' : 'primary'}
            disabled={!value || busy || (!pending && value === row.mapped)}
            onClick={() => save(value)}
          >
            {value === 'skip' ? t`Stop importing` : pending ? t`Approve` : t`Save`}
          </Button>
          <Button
            aria-describedby={`${id}-label`}
            variant="ghost"
            disabled={busy}
            onClick={() => {
              if (pending) save('skip');
              else {
                setEditing(false);
                setPick(undefined);
              }
            }}
          >
            {pending ? t`Skip` : t`Cancel`}
          </Button>
          {editing && !row.field && row.mapped && value && value !== row.mapped ? (
            <p className="w-full text-xs text-warning">
              <Trans>Changing the list resets its field mappings.</Trans>
            </p>
          ) : null}
        </div>
      ) : (
        <div className="flex min-w-0 flex-[2_1_12rem] items-center gap-2">
          <ArrowRight size={14} aria-hidden className="shrink-0 text-muted-foreground" />
          <span className="flex-1 text-muted-foreground">
            {mapped?.label ?? (row.skipped ? t`Skipped` : t`Not set`)}
          </span>
          <Button
            variant="ghost"
            size="small"
            aria-label={t`Change ${row.label}`}
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            <Trans>Change</Trans>
          </Button>
        </div>
      )}
    </div>
  );
}
