import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { FieldView, ObjectView } from '@retainer/shared';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  ChevronUp,
  Columns3,
  ListFilter,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { filterValue, filterValueErrorMessage } from '../../fields/common.js';
import { fields } from '../../fields/index.js';
import { cn } from '../../ui/core.js';
import {
  ApiName,
  Button,
  Checkbox,
  Form,
  IconLabel,
  MenuItem,
  MenuLabel,
  MenuList,
  OptionList,
  PanelBody,
  PanelFooter,
  PanelHeader,
  Popover,
  Segmented,
  SelectMenu,
} from '../../ui/index.js';
import { isSourceColumn, listFilterOperators, SourceFilter } from '../events/event-list.js';
import { useAgentDescription, useApiName } from '../view.js';
import {
  type FilterClause,
  isSortable,
  operatorLabel,
  type RowDensity,
  type SortState,
  setColumnVisible,
  shiftColumn,
} from './list-state.js';
import type { MobilePanel } from './view-tools.js';

const BUILT_IN_SORTS = [
  { name: 'updatedAt', label: msg`Updated` },
  { name: 'createdAt', label: msg`Created` },
];

/** What a filter's value starts as when its operator is chosen. */
const initialFilterValue = (operator: string): unknown =>
  operator === 'isNull' || operator === 'isEmpty'
    ? true
    : operator === 'containsAny' || operator === 'containsAll'
      ? []
      : '';

const fieldOption = (f: FieldView, apiName?: string) => ({
  value: f.name,
  label: f.label,
  // Search finds a field by its API name too, where it is shown.
  ...(apiName ? { keywords: apiName } : {}),
  content: <FieldLabel field={f} />,
});

/** A field's name with its type's icon, and its API name in Agent view. */
function FieldLabel({ field }: { field: FieldView }) {
  const apiName = useApiName()(field.name);
  const description = useAgentDescription()(field.description);
  return (
    <IconLabel icon={fields[field.type].icon}>
      {field.label}
      {apiName ? <ApiName title={description}>{apiName}</ApiName> : null}
    </IconLabel>
  );
}

/** Pick a field to sort by; the direction applies to whichever is chosen. */
export function SortMenu({
  mobile,
  object,
  sort,
  onChange,
}: {
  mobile?: MobilePanel;
  object: ObjectView;
  sort: SortState | undefined;
  onChange: (sort: SortState | undefined) => void;
}) {
  const { t, i18n } = useLingui();
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<'asc' | 'desc'>('asc');
  const options = [
    ...object.fields.filter(isSortable).map((f) => fieldOption(f)),
    ...BUILT_IN_SORTS.map((s) => ({ value: s.name, label: i18n._(s.label) })),
  ];
  const current = sort ? (options.find((o) => o.value === sort.field)?.label ?? sort.field) : '';
  const shownDirection = sort?.direction ?? direction;
  return (
    <Popover
      label={t`Sort records`}
      align="end"
      open={open}
      onOpenChange={setOpen}
      trigger={
        <Button
          variant="ghost"
          size="icon"
          touch
          className={cn('shrink-0', sort && 'bg-selection text-foreground')}
          aria-label={t`Sort`}
          tooltip={
            sort
              ? t`Sort by ${current} (${sort.direction === 'asc' ? t`ascending` : t`descending`})`
              : t`Choose how to sort`
          }
        >
          <ArrowUpDown size={16} aria-hidden />
        </Button>
      }
      {...mobile}
    >
      <OptionList
        label={t`Sort by`}
        placeholder={t`Search fields…`}
        searchable={options.length > 7}
        options={options}
        selected={sort ? [sort.field] : []}
        onPick={(field) => {
          onChange({ field, direction: shownDirection });
          if (mobile) mobile.onOpenChange(false);
          else setOpen(false);
        }}
      />
      <PanelFooter>
        <Segmented
          label={t`Sort direction`}
          className="pointer-coarse:[&>button]:min-h-11"
          value={shownDirection}
          options={[
            { value: 'asc', label: t`Ascending`, icon: <ArrowUp size={12} /> },
            { value: 'desc', label: t`Descending`, icon: <ArrowDown size={12} /> },
          ]}
          onChange={(next) => {
            setDirection(next);
            if (sort) onChange({ field: sort.field, direction: next });
          }}
        />
        {sort ? (
          <Button variant="ghost" size="small" touch onClick={() => onChange(undefined)}>
            <X size={14} />
            <Trans>Clear</Trans>
          </Button>
        ) : null}
      </PanelFooter>
    </Popover>
  );
}

/** First the field to filter on, from a searchable list; then its condition and value. */
export function FilterMenu({
  mobile,
  object,
  onApply,
  onError,
  filters,
  clear,
  custom,
  onEditAgent,
}: {
  mobile?: MobilePanel;
  object: ObjectView;
  filters: { id: string; text: string; remove: () => void }[];
  clear: () => void;
  custom: boolean;
  onEditAgent?: () => void;
  onApply: (clause: FilterClause) => void;
  onError: (message: MessageDescriptor) => void;
}) {
  const { t, i18n } = useLingui();
  const apiName = useApiName();
  const [open, setOpen] = useState(false),
    [field, setField] = useState(''),
    [operator, setOperator] = useState('eq'),
    [value, setValue] = useState<unknown>('');
  const count = filters.length;
  const selected = object.fields.find((f) => f.name === field);
  function choose(name: string) {
    const f = object.fields.find((f) => f.name === name);
    setField(name);
    const first = f ? (listFilterOperators(f)[0] ?? 'isNull') : 'eq';
    setOperator(first);
    setValue(f?.type === 'boolean' ? true : f?.type === 'number' ? 0 : initialFilterValue(first));
  }
  function apply() {
    if (!selected) return;
    if (isSourceColumn(selected) && !value) return onError(msg`Choose a source`);
    try {
      onApply({ field: selected.name, operator, value: filterValue(selected, operator, value) });
      if (mobile) mobile.onOpenChange(false);
      else setOpen(false);
      setField('');
    } catch (e) {
      onError(filterValueErrorMessage(e, selected, operator));
    }
  }
  return (
    <Popover
      label={t`Add a filter`}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setField('');
      }}
      trigger={
        <Button
          variant="ghost"
          size="icon"
          touch
          className={cn('shrink-0', count > 0 && 'bg-selection text-foreground')}
          aria-label={t`Filter`}
          tooltip={count ? t`Add a filter · ${count} active` : t`Add a filter`}
        >
          <ListFilter size={16} aria-hidden />
        </Button>
      }
      {...mobile}
    >
      {!selected && count > 0 && (
        <div className="max-h-[30dvh] overflow-auto border-b border-border p-2 text-sm">
          <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
            <Trans>Active filters</Trans>
            {count > 1 && (
              <Button variant="ghost" size="small" onClick={clear}>
                <Trans>Clear all</Trans>
              </Button>
            )}
          </div>
          {filters.map(({ id, text, remove }) => (
            <div key={id} className="flex items-center gap-2 ps-1">
              <span className="min-w-0 flex-1 wrap-anywhere">{text}</span>
              <Button
                variant="ghost"
                size="iconSmall"
                touch
                aria-label={t`Remove filter: ${text}`}
                tooltip={t`Remove filter`}
                onClick={remove}
              >
                <X size={14} />
              </Button>
            </div>
          ))}
        </div>
      )}
      {!selected && custom && (
        <PanelBody>
          <p className="text-sm text-muted-foreground">
            <Trans>This view has a filter the menu can’t edit.</Trans>
          </p>
          {onEditAgent && (
            <Button size="small" onClick={onEditAgent}>
              <Trans>Edit with agent</Trans>
            </Button>
          )}
        </PanelBody>
      )}
      {selected ? (
        <>
          <PanelHeader
            title={<FieldLabel field={selected} />}
            back={{ label: t`Choose another field`, onClick: () => setField('') }}
          />
          <PanelBody>
            <Form onSubmit={apply} autoFocus>
              <SelectMenu
                label={t`Filter operator`}
                fill
                value={operator}
                options={listFilterOperators(selected).map((o) => ({
                  value: o,
                  label: operatorLabel(o, i18n),
                }))}
                onChange={(next) => {
                  setOperator(next);
                  setValue(initialFilterValue(next));
                }}
              />
              <FilterControl
                field={selected}
                value={value}
                operator={operator}
                onChange={setValue}
                object={object.nameSingular}
              />
              <Button type="submit" variant="primary" className="pointer-coarse:min-h-11">
                <Trans>Apply filter</Trans>
              </Button>
            </Form>
          </PanelBody>
        </>
      ) : (
        <OptionList
          label={t`Filter by`}
          placeholder={t`Search fields…`}
          options={object.fields
            .filter((f) => f.isFilterable)
            .map((f) => fieldOption(f, apiName(f.name)))}
          empty={t`No fields match`}
          onPick={choose}
        />
      )}
    </Popover>
  );
}

/** `columns` is what the grid shows, label first; `order` is the rest by name. */
export function ColumnsMenu({
  mobile,
  kind,
  object,
  columns,
  order,
  onChange,
  onReset,
  rowHeight,
}: {
  mobile?: MobilePanel;
  kind: 'table' | 'board';
  object: ObjectView;
  columns: FieldView[];
  order: string[];
  onChange: (order: string[]) => void;
  onReset: () => void;
  rowHeight?: { value: RowDensity; onChange: (value: RowDensity) => void };
}) {
  const { t } = useLingui();
  const title = kind === 'board' ? t`Card fields` : t`Columns`;
  const label = columns.find((f) => f.name === object.labelField);
  const shown = columns.filter((f) => f !== label);
  const hidden = object.fields.filter(
    (f) => f.name !== object.labelField && !order.includes(f.name),
  );
  return (
    <Popover
      label={kind === 'table' ? t`Visible columns` : title}
      align="end"
      trigger={
        <Button
          variant="ghost"
          size="icon"
          aria-label={rowHeight ? t`Columns and row height` : title}
          touch
        >
          <Columns3 size={16} aria-hidden />
        </Button>
      }
      {...mobile}
    >
      <PanelHeader
        title={title}
        action={
          <Button variant="ghost" size="small" onClick={onReset}>
            <Trans>Reset</Trans>
          </Button>
        }
      />
      <MenuList>
        <MenuLabel>
          <Trans>Shown</Trans>
        </MenuLabel>
        {label ? (
          <MenuItem>
            <Checkbox checked disabled label={<FieldLabel field={label} />} truncate />
          </MenuItem>
        ) : null}
        {shown.map((f, i) => (
          <MenuItem
            key={f.name}
            actions={
              <>
                <Button
                  variant="ghost"
                  size="iconSmall"
                  aria-label={t`Move ${f.label} left`}
                  title={t`Move left`}
                  disabled={i === 0}
                  onClick={() => onChange(shiftColumn(order, f.name, -1))}
                >
                  <ChevronUp size={14} />
                </Button>
                <Button
                  variant="ghost"
                  size="iconSmall"
                  aria-label={t`Move ${f.label} right`}
                  title={t`Move right`}
                  disabled={i === shown.length - 1}
                  onClick={() => onChange(shiftColumn(order, f.name, 1))}
                >
                  <ChevronDown size={14} />
                </Button>
              </>
            }
          >
            <Checkbox
              checked
              onChange={() => onChange(setColumnVisible(order, f.name, false))}
              label={<FieldLabel field={f} />}
              truncate
            />
          </MenuItem>
        ))}
        {hidden.length ? (
          <MenuLabel>
            <Trans>Hidden</Trans>
          </MenuLabel>
        ) : null}
        {hidden.map((f) => (
          <MenuItem key={f.name} muted>
            <Checkbox
              checked={false}
              onChange={() => onChange(setColumnVisible(order, f.name, true))}
              label={<FieldLabel field={f} />}
              truncate
            />
          </MenuItem>
        ))}
      </MenuList>
      {rowHeight ? (
        <PanelFooter>
          <span className="text-xs font-medium">
            <Trans>Row height</Trans>
          </span>
          <Segmented
            label={t`Row height`}
            className="pointer-coarse:[&>button]:min-h-11"
            value={String(rowHeight.value)}
            options={[
              { value: '1', label: t`1 line` },
              { value: '2', label: t`2 lines` },
              { value: '3', label: t`3 lines` },
            ]}
            onChange={(next) => rowHeight.onChange(Number(next) as RowDensity)}
          />
        </PanelFooter>
      ) : null}
    </Popover>
  );
}

function FilterControl(props: {
  field: FieldView;
  value: unknown;
  operator: string;
  onChange: (v: unknown) => void;
  object: string;
}) {
  if (isSourceColumn(props.field))
    return (
      <SourceFilter
        object={props.object}
        value={String(props.value ?? '')}
        onChange={props.onChange}
      />
    );
  const Filter = fields[props.field.type].Filter;
  return <Filter {...props} />;
}
