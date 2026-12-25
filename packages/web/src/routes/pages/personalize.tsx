import { Trans, useLingui } from '@lingui/react/macro';
import { PAGE_LIMITS, type PageParameter } from '@retainer/shared';
import { useId } from 'react';
import { Checkbox, FormField, Input, Textarea } from '../../ui/index.js';
import { RecordSelect } from './record-select.js';
import { InvalidJson } from './shared.js';

/** What the person has filled so far. Text stays text until it is sent. */
export type Personal = {
  inputs: Record<string, string | boolean | undefined>;
  recipient: string | null;
  context: string[];
  /** The display data itself, for a page that declares no parameters. */
  json: string;
};
export const EMPTY_PERSONAL: Personal = { inputs: {}, recipient: null, context: [], json: '' };

export function jsonObject(source: string): Record<string, unknown> | undefined {
  if (!source.trim()) return undefined;
  try {
    const value: unknown = JSON.parse(source);
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {}
  throw new InvalidJson();
}

/** The request for these values. Throws `InvalidJson` for display data that isn't a JSON object. */
export function personalization(parameters: readonly PageParameter[], personal: Personal) {
  const inputs = parameters.length
    ? Object.fromEntries(
        parameters.flatMap(({ key, type, required }) => {
          const value =
            personal.inputs[key] ?? (type === 'boolean' && required ? false : undefined);
          if (value === undefined || value === '') return [];
          return [[key, type === 'number' ? Number(value) : value]];
        }),
      )
    : jsonObject(personal.json);
  return {
    ...(inputs && Object.keys(inputs).length ? { inputs } : {}),
    ...(personal.recipient && !hasRecipient(parameters) ? { recipient: personal.recipient } : {}),
    ...(personal.context.length ? { context: personal.context } : {}),
  };
}

const isRecipient = (parameter: PageParameter) =>
  parameter.type === 'record' && !!parameter.recipient;
const hasRecipient = (parameters: readonly PageParameter[]) => parameters.some(isRecipient);
/** Whether every link must fill this in. */
export const mustFill = (parameter: PageParameter) =>
  !!parameter.required || isRecipient(parameter);

export const missingInput = (parameters: readonly PageParameter[], personal: Personal) =>
  parameters.some(
    (parameter) =>
      // An unticked box is an answer: no.
      parameter.type !== 'boolean' &&
      mustFill(parameter) &&
      (personal.inputs[parameter.key] === undefined || personal.inputs[parameter.key] === ''),
  );

/** One control for each declared parameter, then the records the link is about. */
export function PersonalizeFields({
  parameters,
  value,
  onChange,
}: {
  parameters: readonly PageParameter[];
  value: Personal;
  onChange: (value: Personal) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const set = (key: string, input: string | boolean | undefined) =>
    onChange({ ...value, inputs: { ...value.inputs, [key]: input } });
  return (
    <div className="grid gap-4">
      {parameters.map((parameter) => {
        const { key, label, type } = parameter;
        const current = value.inputs[key];
        if (type === 'boolean')
          return (
            <Checkbox
              key={key}
              label={<bdi>{label}</bdi>}
              checked={current === true}
              onChange={(event) => set(key, event.target.checked)}
            />
          );
        return (
          <FormField
            key={key}
            label={label}
            note={
              isRecipient(parameter) ? t`Recipient` : parameter.required ? t`Required` : t`Optional`
            }
          >
            {parameter.type === 'record' ? (
              <RecordSelect
                label={label}
                object={parameter.object}
                value={typeof current === 'string' ? current : null}
                onChange={(record) => set(key, record)}
              />
            ) : (
              <Input
                touch
                aria-label={label}
                type={type === 'number' ? 'number' : type === 'date' ? 'date' : 'text'}
                step={type === 'number' ? 'any' : undefined}
                dir={type === 'text' ? 'auto' : undefined}
                value={typeof current === 'string' ? current : ''}
                onChange={(event) => set(key, event.target.value)}
              />
            )}
          </FormField>
        );
      })}
      {parameters.length ? null : (
        <div className="grid gap-1.5 text-sm">
          <label htmlFor={`${id}-json`} className="font-medium">
            <Trans>Personalization (JSON, optional)</Trans>
          </label>
          <Textarea
            id={`${id}-json`}
            dir="ltr"
            spellCheck={false}
            value={value.json}
            onChange={(event) => onChange({ ...value, json: event.target.value })}
          />
          <span className="text-xs text-muted-foreground">
            <Trans>
              The page reads these from <code dir="ltr">window.retainer.data</code>.
            </Trans>
          </span>
        </div>
      )}
      {hasRecipient(parameters) ? null : (
        <FormField label={t`Recipient`} note={t`Optional`}>
          <RecordSelect
            label={t`Recipient`}
            value={value.recipient}
            onChange={(recipient) => onChange({ ...value, recipient })}
          />
        </FormField>
      )}
      <FormField
        label={t`Related records`}
        note={t`Optional`}
        hint={t`Linked to the answers. Nothing shows on the page.`}
      >
        <RecordSelect
          label={t`Related records`}
          multiple
          value={value.context}
          onChange={(context) =>
            onChange({ ...value, context: context.slice(0, PAGE_LIMITS.contextRecords) })
          }
        />
      </FormField>
    </div>
  );
}
