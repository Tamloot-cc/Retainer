import { bindableField } from '@retainer/extension';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { useId, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Badge, Button, Loading, MappingDisclosure, Notice } from '../../ui/index.js';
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
  const suggestions = useQuery({
    queryKey: [...detailKey(installation.id), 'suggestions', installation.generation],
    queryFn: ({ signal }) => api.extensionSuggestions(installation.id, undefined, signal),
    enabled: !!release.manifest.functions.find((fn) => fn.trigger.kind === 'configure'),
    refetchInterval: (q) =>
      q.state.data?.status === 'queued' || q.state.data?.status === 'running' ? 3000 : false,
  });
  const suggest = useMutation({
    mutationFn: () => api.configureExtension(installation.id),
    onSuccess: () => suggestions.refetch(),
  });
  if (!detail.data)
    return detail.error ? (
      <Notice error>{detail.error.message}</Notice>
    ) : (
      <Loading>Loading destinations…</Loading>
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
      const objSchema = schema.objects.find((entry) => entry.nameSingular === object?.name);
      const suggested = suggestions.data?.bindings?.[binding.key];
      const bindingOptions = (current.bindingTargets ?? []).filter((target) =>
        schema.objects.some(
          (entry) => entry.nameSingular === target.name && entry.class === binding.class,
        ),
      );
      const rows = [
        {
          binding: binding.key,
          field: undefined as string | undefined,
          label: binding.label,
          options: bindingOptions.map((target) => ({
            ...target,
            label:
              schema.objects.find((o) => o.nameSingular === target.name)?.labelPlural ??
              target.name,
          })),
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
                options: (object.fields ?? [])
                  .filter((target) =>
                    objSchema?.fields.some(
                      (entry) => entry.name === target.name && bindableField(entry, field),
                    ),
                  )
                  .map((target) => ({
                    ...target,
                    label:
                      objSchema?.fields.find((f) => f.name === target.name)?.label ?? target.name,
                  })),
              };
            })
          : []),
      ];
      const waiting = (row: (typeof rows)[number]) =>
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
                fields ? fields + (fields === 1 ? ' field' : ' fields') : null,
                skipped ? `${skipped} skipped` : null,
              ]
                .filter(Boolean)
                .join(' · ') || (list?.mapped ? 'Connected' : 'Not set')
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
            ? 'Enable this extension to change destinations.'
            : 'You can change destinations when the extension is active.'}
        </Notice>
      ) : null}
      {apply.error || suggest.error ? (
        <Notice error>{(apply.error ?? suggest.error)?.message}</Notice>
      ) : null}
      {count || !waitingOnly ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-medium">
            {count ? (
              <>
                Needs review <Badge tone="pending">{count}</Badge>
              </>
            ) : (
              <Badge tone="success">No pending decisions</Badge>
            )}
          </h2>
          {groups.length > 0 &&
          release.manifest.functions.some((fn) => fn.trigger.kind === 'configure') ? (
            <Button
              size="small"
              disabled={locked || suggest.isPending || configuring}
              onClick={() => suggest.mutate()}
            >
              {configuring ? 'Finding suggestions…' : 'Suggest again'}
            </Button>
          ) : null}
        </div>
      ) : null}
      {section('pending')}
      {!waitingOnly && groups.some((g) => g.other.length) ? (
        <div className="space-y-2">
          {count ? <h2 className="pt-2 font-medium">Other destinations</h2> : null}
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
                {optionLabel('createPeople', value)}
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
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [pick, setPick] = useState<string>();
  const suggested = row.options.find((option) => option.name === row.suggested);
  const value = pick ?? row.mapped ?? suggested?.id ?? (row.create ? 'create' : '');
  const label = row.field ? row.label : 'Record list';
  const path = [row.binding, row.field].filter(Boolean).join('.');
  const mapped = row.options.find((option) => option.id === row.mapped);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border px-4 py-3">
      <div className="flex min-w-0 flex-1 basis-36 flex-wrap items-center gap-2">
        {pending || editing ? (
          <label id={`${id}-label`} htmlFor={id}>
            {label}
            {!row.field ? <span className="sr-only"> for {row.label}</span> : null}
          </label>
        ) : (
          <span>{label}</span>
        )}
        {pending && suggested && value === suggested.id ? <Badge>Suggested</Badge> : null}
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
              <option value="">Choose destination</option>
              {row.create ? <option value="create">Create {row.label}</option> : null}
              {row.options.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
              {!pending && !row.skipped ? <option value="skip">Stop importing</option> : null}
            </select>
          </div>
          <Button
            aria-describedby={`${id}-label`}
            variant={value === 'skip' ? 'destructive' : 'primary'}
            disabled={!value || busy || (!pending && value === row.mapped)}
            onClick={() => save(value)}
          >
            {value === 'skip' ? 'Stop importing' : pending ? 'Approve' : 'Save'}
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
            {pending ? 'Skip' : 'Cancel'}
          </Button>
          {editing && !row.field && row.mapped && value && value !== row.mapped ? (
            <p className="w-full text-xs text-warning">
              Changing the list resets its field mappings.
            </p>
          ) : null}
        </div>
      ) : (
        <div className="flex min-w-0 flex-[2_1_12rem] items-center gap-2">
          <ArrowRight size={14} aria-hidden className="shrink-0 text-muted-foreground" />
          <span className="flex-1 text-muted-foreground">
            {mapped?.label ?? (row.skipped ? 'Skipped' : 'Not set')}
          </span>
          <Button
            variant="ghost"
            size="small"
            aria-label={`Change ${row.label}`}
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            Change
          </Button>
        </div>
      )}
    </div>
  );
}
