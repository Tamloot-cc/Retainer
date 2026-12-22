import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { readErrorMessage } from '../../api/read-errors.js';
import { type PickerOption, SelectMenu } from '../../ui/index.js';
import { objectByName, recordTitle, useDebounced } from '../state.js';

type Props = {
  label: string;
  /** Only this object's records; every object's when unset. */
  object?: string | undefined;
  placeholder?: string;
} & (
  | { multiple?: false; value: string | null; onChange: (id: string) => void }
  | { multiple: true; value: string[]; onChange: (ids: string[]) => void }
);

/** Finds records by name. Without an object it searches the whole workspace. */
export function RecordSelect(props: Props) {
  const { t, i18n } = useLingui();
  const { session, schema } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const query = useDebounced(search.trim());
  const [seen, setSeen] = useState<Record<string, PickerOption>>({});
  const found = useQuery({
    queryKey: [session.workspace.id, 'pages', 'records', props.object ?? '', query],
    queryFn: async ({ signal }) =>
      props.object
        ? (await api.queryRecords(props.object, { search: query || undefined, limit: 20 }, signal))
            .records
        : (await api.search({ query, limit: 20 }, signal)).records,
    enabled: open && (!!props.object || !!query),
    placeholderData: (previous) => previous,
  });
  const options = (found.data ?? []).map(
    (record): PickerOption => ({
      value: record.id,
      label: recordTitle(record, t`Untitled record`),
      ...(props.object
        ? {}
        : { hint: objectByName(schema, record.object)?.labelSingular ?? record.object }),
    }),
  );
  const chosen = props.multiple ? props.value : props.value ? [props.value] : [];
  const missing = chosen.filter((id) => !options.some((option) => option.value === id));
  const all = [...missing.flatMap((id) => seen[id] ?? []), ...options];
  const remember = (ids: string[]) =>
    setSeen((before) => ({
      ...before,
      ...Object.fromEntries(
        all.filter((option) => ids.includes(option.value)).map((option) => [option.value, option]),
      ),
    }));
  const searching = search.trim() !== query || found.isPlaceholderData;
  const status = found.error
    ? i18n._(readErrorMessage(found.error))
    : !props.object && !query
      ? t`Type a name to search.`
      : searching || (found.isFetching && !found.data)
        ? t`Searching…`
        : undefined;
  const shared = {
    label: props.label,
    options: all,
    fill: true,
    onSearchChange: setSearch,
    onOpenChange: (next: boolean) => {
      setOpen(next);
      if (!next) setSearch('');
    },
    searching,
    ...(status ? { status } : {}),
    placeholder: props.placeholder ?? t`Choose a record…`,
  };
  return props.multiple ? (
    <SelectMenu
      {...shared}
      multiple
      value={props.value}
      onChange={(ids) => {
        remember(ids);
        props.onChange(ids);
      }}
    />
  ) : (
    <SelectMenu
      {...shared}
      value={props.value}
      fallback={t`Chosen record`}
      onChange={(id) => {
        remember([id]);
        props.onChange(id);
      }}
    />
  );
}
