import { bindableField } from '@retainer/extension';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Button, Notice, Row, Stack } from '../../ui/index.js';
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
    refetchInterval: installation.state === 'active' ? false : 2000,
  });
  const [picks, setPicks] = useState<Record<string, string>>({});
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
      setPicks({});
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
  if (!detail.data) return detail.error ? <Notice error>{detail.error.message}</Notice> : null;
  const current = detail.data;
  const rows =
    release.manifest.bindings
      ?.flatMap((binding) => {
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
        return [
          {
            binding: binding.key,
            field: undefined as string | undefined,
            label: binding.label,
            options: bindingOptions,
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
                  label: field.label,
                  create: canCreateField(binding, field),
                  suggested: choice?.action === 'existing' ? choice.field : undefined,
                  options: (object.fields ?? []).filter((target) =>
                    objSchema?.fields.some(
                      (entry) => entry.name === target.name && bindableField(entry, field),
                    ),
                  ),
                };
              })
            : []),
        ];
      })
      .filter(
        (row) =>
          !waitingOnly ||
          current.waiting?.some(
            (item) =>
              item.binding === row.binding &&
              (row.field === undefined
                ? item.kind === 'binding'
                : item.kind === 'field' && row.field === item.key),
          ),
      ) ?? [];
  return (
    <Stack>
      {!waitingOnly && release.manifest.settings.createPeople?.options ? (
        <label>
          {release.manifest.settings.createPeople.label}{' '}
          <select
            value={String(current.settings.createPeople ?? release.manifest.createPeople)}
            disabled={apply.isPending}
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
      {rows.map((row) => {
        const path = [row.binding, row.field].filter(Boolean).join('.');
        const value =
          picks[path] ??
          row.mapped ??
          row.options.find((option) => option.name === row.suggested)?.id ??
          (row.create ? 'create' : '');
        return (
          <Row key={path}>
            <label>
              {row.label}{' '}
              <select
                name={path}
                aria-label={row.label}
                value={value}
                onChange={(event) => setPicks({ ...picks, [path]: event.target.value })}
              >
                <option value="">Choose destination</option>
                {row.create ? <option value="create">Create {row.label}</option> : null}
                {row.options.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                  </option>
                ))}
              </select>
            </label>
            <Button
              disabled={!value || apply.isPending}
              onClick={() =>
                apply.mutate({
                  changes: [
                    {
                      binding: row.binding,
                      field: row.field,
                      action: value === 'create' ? 'create' : 'existing',
                      id: value === 'create' ? undefined : value,
                    },
                  ],
                })
              }
            >
              Approve
            </Button>
            <Button
              disabled={apply.isPending}
              onClick={() =>
                apply.mutate({
                  changes: [{ binding: row.binding, field: row.field, action: 'skip' }],
                })
              }
            >
              Dismiss
            </Button>
          </Row>
        );
      })}
      {rows.length && release.manifest.functions.some((fn) => fn.trigger.kind === 'configure') ? (
        <Button disabled={suggest.isPending} onClick={() => suggest.mutate()}>
          Suggest again
        </Button>
      ) : null}
      {apply.error || suggest.error ? (
        <Notice error>{(apply.error ?? suggest.error)?.message}</Notice>
      ) : null}
    </Stack>
  );
}
