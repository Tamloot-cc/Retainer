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
  value: string | null;
  /** The chosen record's name, when it is known before a search finds it. */
  valueLabel?: string | undefined;
  onChange: (id: string) => void;
};

/** Finds records by name. Without an object it searches the whole workspace. */
export function RecordSelect(props: Props) {
  const { t, i18n } = useLingui();
  const { session, schema } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const query = useDebounced(search.trim());
  const [seen, setSeen] = useState<PickerOption>();
  const found = useQuery({
    queryKey: [session.workspace.id, 'recordSelect', props.object ?? '', query],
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
  const known = props.value !== null && options.some((option) => option.value === props.value);
  const chosen =
    props.value !== null && !known
      ? (seen ?? (props.valueLabel ? { value: props.value, label: props.valueLabel } : undefined))
      : undefined;
  const all = chosen?.value === props.value ? [chosen, ...options] : options;
  const searching = search.trim() !== query || found.isPlaceholderData;
  const status = found.error
    ? i18n._(readErrorMessage(found.error))
    : !props.object && !query
      ? t`Type a name to search.`
      : searching || (found.isFetching && !found.data)
        ? t`Searching…`
        : undefined;
  return (
    <SelectMenu
      label={props.label}
      options={all}
      fill
      searching={searching}
      {...(status ? { status } : {})}
      placeholder={props.placeholder ?? t`Choose a record…`}
      value={props.value}
      fallback={t`Chosen record`}
      onSearchChange={setSearch}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch('');
      }}
      onChange={(id) => {
        setSeen(all.find((option) => option.value === id));
        props.onChange(id);
      }}
    />
  );
}
