import type { MessageDescriptor } from '@lingui/core';
import { msg, t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { type InputSchema, type JobPrepareInput, jobPrepareInput } from '@retainer/shared';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { Checkbox, Input, Label, Notice, Textarea } from '../../ui/index.js';
import { NativeSelect } from '../../ui/native-select.js';
import { InfoHint } from '../../ui/tooltip.js';
import { englishI18n } from '../records/words.js';

type JobInput = JobPrepareInput['input'];

export function JobInputForm({
  schema,
  children,
  disabled = false,
  onSubmit,
}: {
  schema: InputSchema;
  children?: ReactNode;
  disabled?: boolean;
  onSubmit: (input: JobInput) => void;
}) {
  const { i18n } = useLingui();
  const [error, setError] = useState<MessageDescriptor>();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const values: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(schema.properties ?? {})) {
        if (
          !schema.required?.includes(key) &&
          inlineText(field) &&
          !String(form.get(key) ?? '').trim()
        )
          continue;
        if (form.has(`null:${key}`)) values[key] = null;
        else if (form.has(key)) values[key] = readValue(key, field, String(form.get(key)));
      }
      const input = jobPrepareInput.shape.input.parse(values);
      setError(undefined);
      onSubmit(input);
    } catch (error) {
      setError(
        error instanceof InvalidJobInput
          ? error.descriptor
          : msg`Check the answers. Some are missing or the wrong kind.`,
      );
    }
  }
  return (
    <form className="space-y-3" onSubmit={submit}>
      <fieldset disabled={disabled} className="min-w-0 space-y-3 empty:hidden">
        {Object.entries(schema.properties ?? {}).map(([key, field]) => (
          <JobInputField
            key={key}
            name={key}
            field={field}
            required={schema.required?.includes(key) ?? false}
          />
        ))}
      </fieldset>
      {error ? <Notice error>{i18n._(error)}</Notice> : null}
      {children}
    </form>
  );
}

export function fieldLabel(key: string): string {
  const words = key.replace(/[-_]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function inputText(value: unknown, i18n = englishI18n()) {
  if (value === null) return translate(i18n)`No value`;
  if (typeof value === 'string') return value || translate(i18n)`Empty text`;
  if (typeof value === 'boolean') return value ? translate(i18n)`Yes` : translate(i18n)`No`;
  return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
}

/** The inputs a job starts with, each in words under its own name. */
export const inputRows = (input: Record<string, unknown> | undefined, i18n = englishI18n()) =>
  Object.entries(input ?? {}).map(([key, value]) => ({
    label: fieldLabel(key),
    value: inputText(value, i18n),
  }));

class InvalidJobInput extends Error {
  constructor(readonly descriptor: MessageDescriptor) {
    super('Invalid job input');
  }
}

function readValue(key: string, field: InputSchema, value: string): unknown {
  switch (field.type) {
    case 'boolean':
      return value === 'true';
    case 'number':
    case 'integer':
      return Number(value);
    case 'array':
    case 'object':
      try {
        const parsed: unknown = JSON.parse(value);
        if (field.type === 'array' ? Array.isArray(parsed) : isObject(parsed)) return parsed;
      } catch {
        // Report the field and expected shape below.
      }
      throw new InvalidJobInput(
        field.type === 'array'
          ? msg`${fieldLabel(key)} needs a JSON array.`
          : msg`${fieldLabel(key)} needs a JSON object.`,
      );
    default:
      return value;
  }
}

function isObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Nullable fields distinguish omitted, explicit null and empty text.
const inlineText = (field: InputSchema) => field.type === 'string' && !field.nullable;
// Checked is yes, and unchecked leaves it out.
const inlineYes = (field: InputSchema) => field.type === 'boolean' && !field.nullable;

function JobInputField({
  name,
  field,
  required,
}: {
  name: string;
  field: InputSchema;
  required: boolean;
}) {
  const { t } = useLingui();
  const id = useId();
  const [included, setIncluded] = useState(required);
  const onlyNull = field.type === 'null';
  const [isNull, setIsNull] = useState(onlyNull);
  const label = fieldLabel(name);
  const hint = field.description ? (
    <InfoHint label={label}>
      <bdi>{field.description}</bdi>
    </InfoHint>
  ) : null;
  if (!required && inlineYes(field))
    return (
      <div className="flex items-center gap-1.5">
        <Checkbox name={name} value="true" label={label} />
        {hint}
      </div>
    );
  if (!required && inlineText(field)) {
    return (
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5">
          <Label htmlFor={id}>
            <span className="wrap-anywhere">
              {label}{' '}
              <span className="font-normal text-muted-foreground">
                <Trans>(optional)</Trans>
              </span>
            </span>
          </Label>
          {hint}
        </div>
        <Textarea prose rows={3} id={id} name={name} dir="auto" maxLength={field.maxLength} />
      </div>
    );
  }
  const description = field.description ? `${id}-description` : undefined;
  const props = { id, name, 'aria-describedby': description };
  return (
    <div className="space-y-1">
      {required ? (
        <Label htmlFor={isNull ? `${id}-null` : id}>{fieldLabel(name)}</Label>
      ) : (
        <Checkbox
          checked={included}
          onChange={(event) => setIncluded(event.target.checked)}
          aria-describedby={description}
          label={
            <>
              {fieldLabel(name)}{' '}
              <span className="text-muted-foreground">
                <Trans>(optional)</Trans>
              </span>
            </>
          }
        />
      )}
      {field.description ? (
        <p id={description} className="text-sm text-muted-foreground">
          {field.description}
        </p>
      ) : null}
      {included ? (
        <>
          {field.nullable || onlyNull ? (
            <>
              <Checkbox
                id={`${id}-null`}
                name={`null:${name}`}
                label={t`No value`}
                aria-label={required ? t`${fieldLabel(name)}, No value` : undefined}
                checked={isNull}
                disabled={onlyNull}
                onChange={(event) => setIsNull(event.target.checked)}
              />
              {onlyNull ? <input type="hidden" name={`null:${name}`} value="true" /> : null}
            </>
          ) : null}
          {isNull ? null : (
            <>
              {!required ? (
                <label htmlFor={id} className="sr-only">
                  {fieldLabel(name)} <Trans>value</Trans>
                </label>
              ) : null}
              <JobInputControl field={field} {...props} />
            </>
          )}
        </>
      ) : null}
    </div>
  );
}

function JobInputControl({
  field,
  ...props
}: {
  field: InputSchema;
  id: string;
  name: string;
  'aria-describedby': string | undefined;
}) {
  if (field.type === 'boolean')
    return (
      <NativeSelect {...props} required defaultValue="">
        <option value="">
          <Trans>Choose…</Trans>
        </option>
        <option value="true">
          <Trans>Yes</Trans>
        </option>
        <option value="false">
          <Trans>No</Trans>
        </option>
      </NativeSelect>
    );
  if (field.type === 'number' || field.type === 'integer')
    return <Input {...props} required type="number" step={field.type === 'integer' ? 1 : 'any'} />;
  if (field.type === 'array' || field.type === 'object')
    return (
      <Textarea {...props} required placeholder={field.type === 'array' ? '[]' : '{}'} rows={3} />
    );
  return <Input {...props} maxLength={field.maxLength} />;
}
