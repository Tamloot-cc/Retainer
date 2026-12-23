import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  type FieldType,
  PAGE_FIELD_TYPES,
  PAGE_KEY_PATTERN,
  PAGE_LIMITS,
  type PageParameter,
} from '@retainer/shared';
import { Plus, Trash2 } from 'lucide-react';
import { useId } from 'react';
import { useWorkspace } from '../../api/client.js';
import { Button, Checkbox, FormField, Input } from '../../ui/index.js';
import { NativeSelect } from '../../ui/native-select.js';
import { objectByName, sortObjects } from '../state.js';

/** A parameter being edited: what is typed, before it is valid. */
export type ParameterRow = {
  id: string;
  key: string;
  label: string;
  type: PageParameter['type'];
  required: boolean;
  object: string;
  recipient: boolean;
  fields: { id: string; name: string; field: string }[];
};

const SHOWN: ReadonlySet<FieldType> = new Set(PAGE_FIELD_TYPES);
const TYPES = {
  text: msg`Text`,
  number: msg`Number`,
  boolean: msg`Yes or no`,
  date: msg`Date`,
  record: msg({ context: 'page input', message: 'Record' }),
};

export const rowsOf = (parameters: readonly PageParameter[]): ParameterRow[] =>
  parameters.map((parameter, index) => ({
    id: `${index}-${parameter.key}`,
    key: parameter.key,
    label: parameter.label,
    type: parameter.type,
    required: parameter.required ?? false,
    object: parameter.type === 'record' ? parameter.object : '',
    recipient: parameter.type === 'record' && (parameter.recipient ?? false),
    fields:
      parameter.type === 'record'
        ? Object.entries(parameter.fields ?? {}).map(([name, field]) => ({ id: name, name, field }))
        : [],
  }));

const repeats = ({ fields }: ParameterRow) => {
  const names = fields.map(({ name }) => name.trim()).filter(Boolean);
  return new Set(names).size !== names.length;
};

export const parametersOf = (rows: readonly ParameterRow[]): PageParameter[] =>
  rows.map(({ key, label, type, required, object, recipient, fields }) => {
    const common = { key: key.trim(), label: label.trim(), ...(required ? { required } : {}) };
    return type === 'record'
      ? {
          ...common,
          type,
          object,
          fields: Object.fromEntries(fields.map(({ name, field }) => [name.trim(), field])),
          ...(recipient ? { recipient } : {}),
        }
      : { ...common, type };
  });

/** The inputs a link takes, and which record fields the page shows. */
export function ParameterEditor({
  rows,
  onChange,
}: {
  rows: ParameterRow[];
  onChange: (rows: ParameterRow[]) => void;
}) {
  const { t, i18n } = useLingui();
  const { schema } = useWorkspace();
  const id = useId();
  const objects = sortObjects(schema.objects);
  const update = (row: string, change: Partial<ParameterRow>) =>
    onChange(rows.map((other) => (other.id === row ? { ...other, ...change } : other)));
  return (
    <div className="grid gap-3">
      {rows.map((row, index) => {
        const at = `${id}-${row.id}`;
        const object = objectByName(schema, row.object);
        const fields = object?.fields.filter((field) => SHOWN.has(field.type)) ?? [];
        const position = index + 1;
        return (
          <fieldset key={row.id} className="grid min-w-0 gap-3 rounded-lg border border-border p-3">
            <legend className="px-1 text-xs text-muted-foreground">{t`Input ${position}`}</legend>
            <div className="grid gap-3 sm:grid-cols-3">
              <label htmlFor={`${at}-label`} className="grid gap-1.5 text-sm font-medium">
                <Trans>Label</Trans>
                <Input
                  touch
                  id={`${at}-label`}
                  dir="auto"
                  required
                  maxLength={200}
                  value={row.label}
                  onChange={(event) => update(row.id, { label: event.target.value })}
                />
              </label>
              <label htmlFor={`${at}-key`} className="grid gap-1.5 text-sm font-medium">
                <Trans>Name in the page</Trans>
                <Input
                  touch
                  id={`${at}-key`}
                  dir="ltr"
                  required
                  pattern={PAGE_KEY_PATTERN}
                  title={t`Start with a letter, then use letters, digits and underscores.`}
                  value={row.key}
                  onChange={(event) => update(row.id, { key: event.target.value })}
                />
              </label>
              <label htmlFor={`${at}-type`} className="grid gap-1.5 text-sm font-medium">
                <Trans>Type</Trans>
                <NativeSelect
                  id={`${at}-type`}
                  controlSize="small"
                  value={row.type}
                  onChange={(event) =>
                    update(row.id, { type: event.target.value as ParameterRow['type'] })
                  }
                >
                  {Object.entries(TYPES).map(([type, label]) => (
                    <option key={type} value={type}>
                      {i18n._(label)}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            </div>
            {row.type === 'record' ? (
              <>
                <label htmlFor={`${at}-object`} className="grid gap-1.5 text-sm font-medium">
                  <Trans>Records from</Trans>
                  <NativeSelect
                    id={`${at}-object`}
                    controlSize="small"
                    required
                    value={object?.nameSingular ?? row.object}
                    onChange={(event) => update(row.id, { object: event.target.value, fields: [] })}
                  >
                    <option value="">{t`Choose…`}</option>
                    {row.object && !object ? (
                      <option value={row.object}>{t`Removed object`}</option>
                    ) : null}
                    {objects.map((option) => (
                      <option key={option.nameSingular} value={option.nameSingular}>
                        {option.labelPlural}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
                <FormField
                  label={t`Fields the visitor can see`}
                  hint={t`Without any, the record is only linked to the answers.`}
                  {...(repeats(row)
                    ? {
                        error: t`Give each field its own name in the page.`,
                        errorId: `${at}-repeated`,
                      }
                    : {})}
                >
                  {row.fields.map((shown) => {
                    const change = (next: Partial<typeof shown>) =>
                      update(row.id, {
                        fields: row.fields.map((other) =>
                          other.id === shown.id ? { ...other, ...next } : other,
                        ),
                      });
                    // The saved form is keyed by these names, so a repeated one would drop a field.
                    const repeated = row.fields.some(
                      (other) =>
                        other.id !== shown.id &&
                        !!shown.name.trim() &&
                        other.name.trim() === shown.name.trim(),
                    );
                    const known = fields.some((field) => field.name === shown.field);
                    return (
                      <div key={shown.id} className="flex min-w-0 items-center gap-2">
                        <NativeSelect
                          className="flex-1"
                          controlSize="small"
                          aria-label={t`Field`}
                          required
                          value={shown.field}
                          onChange={(event) =>
                            change({
                              field: event.target.value,
                              name: shown.name || event.target.value,
                            })
                          }
                        >
                          <option value="">{t`Choose a field…`}</option>
                          {shown.field && !known ? (
                            <option value={shown.field}>{t`Removed field`}</option>
                          ) : null}
                          {fields.map((field) => (
                            <option key={field.name} value={field.name}>
                              {field.label}
                            </option>
                          ))}
                        </NativeSelect>
                        <div className="min-w-0 flex-1">
                          <Input
                            touch
                            dir="ltr"
                            aria-label={t`Name in the page`}
                            placeholder={t`Name in the page`}
                            required
                            pattern={PAGE_KEY_PATTERN}
                            title={t`Start with a letter, then use letters, digits and underscores.`}
                            aria-invalid={repeated || undefined}
                            aria-describedby={repeated ? `${at}-repeated` : undefined}
                            ref={(input) =>
                              input?.setCustomValidity(
                                repeated ? t`Give each field its own name in the page.` : '',
                              )
                            }
                            value={shown.name}
                            onChange={(event) => change({ name: event.target.value })}
                          />
                        </div>
                        <Button
                          size="icon"
                          variant="ghost"
                          touch
                          aria-label={t`Remove field`}
                          onClick={() =>
                            update(row.id, {
                              fields: row.fields.filter((other) => other.id !== shown.id),
                            })
                          }
                        >
                          <Trash2 size={14} aria-hidden />
                        </Button>
                      </div>
                    );
                  })}
                  <div>
                    <Button
                      size="small"
                      touch
                      disabled={!fields.length}
                      onClick={() =>
                        update(row.id, {
                          fields: [...row.fields, { id: crypto.randomUUID(), name: '', field: '' }],
                        })
                      }
                    >
                      <Plus size={12} aria-hidden /> <Trans>Show a field</Trans>
                    </Button>
                  </div>
                </FormField>
              </>
            ) : null}
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              {row.type === 'record' ? (
                <Checkbox
                  label={t`This is who the link is for`}
                  checked={row.recipient}
                  onChange={(event) =>
                    // At most one input can be the recipient.
                    onChange(
                      rows.map((other) => ({
                        ...other,
                        recipient: event.target.checked
                          ? other.id === row.id
                          : other.recipient && other.id !== row.id,
                      })),
                    )
                  }
                />
              ) : null}
              <Checkbox
                label={t`Required`}
                checked={row.required || (row.type === 'record' && row.recipient)}
                disabled={row.type === 'record' && row.recipient}
                onChange={(event) => update(row.id, { required: event.target.checked })}
              />
              <Button
                size="small"
                variant="ghost"
                touch
                className="ms-auto"
                onClick={() => onChange(rows.filter((other) => other.id !== row.id))}
              >
                <Trans>Remove input</Trans>
              </Button>
            </div>
          </fieldset>
        );
      })}
      <div>
        <Button
          touch
          disabled={rows.length >= PAGE_LIMITS.parameters}
          onClick={() =>
            onChange([
              ...rows,
              {
                id: crypto.randomUUID(),
                key: '',
                label: '',
                type: 'text',
                required: false,
                object: '',
                recipient: false,
                fields: [],
              },
            ])
          }
        >
          <Plus size={14} aria-hidden /> <Trans>Add input</Trans>
        </Button>
      </div>
    </div>
  );
}
