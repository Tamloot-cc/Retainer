import type { I18n } from '@lingui/core';
import { msg, t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  bindableField,
  type ExtensionBinding,
  type ExtensionBindingChoices,
} from '@retainer/extension';
import type { FieldView, ObjectView } from '@retainer/shared';
import { Ban, Plus } from 'lucide-react';
import { useState } from 'react';
import {
  Badge,
  Button,
  Destination,
  FieldMap,
  FieldMapRow,
  IconLabel,
  Input,
  Label,
  MappingCard,
  MappingDisclosure,
  MappingList,
  Notice,
  ObjectIcon,
  objectIcon,
  type PickerOption,
  Row,
  SelectMenu,
} from '../../ui/index.js';
import { englishI18n } from '../records/words.js';
import { objectByName } from '../state.js';

/**
 * Where an extension's data goes, in plain words: each kind of record it
 * imports (a binding) points at a list in the workspace, and each of its
 * fields at a field there. The form and the summaries share one shape.
 */

type Choice = ExtensionBindingChoices[string];
type FieldChoice = NonNullable<Exclude<Choice, { action: 'skip' }>['fields']>[string];
type Rule = ExtensionBinding['fields'][number];
export type BindingReviewIssue = { binding: string; field?: string; message: string };

/** Menu values that aren't API names. */
const CREATE = '__create',
  SKIP = '__skip';

/** A menu's own rows after the workspace's: add a new one, and not importing. */
function extraOptions(
  create: string | undefined,
  allowSkip = true,
  i18n = englishI18n(),
): PickerOption[] {
  return [
    ...(create
      ? [{ value: CREATE, label: create, content: <IconLabel icon={Plus}>{create}</IconLabel> }]
      : []),
    ...(allowSkip
      ? [
          {
            value: SKIP,
            label: translate(i18n)`Don’t import`,
            content: (
              <IconLabel icon={Ban}>
                <Trans>Don’t import</Trans>
              </IconLabel>
            ),
          },
        ]
      : []),
  ];
}
/** A choice as a menu value: the existing name, a new one, not imported, or none yet. */
function menuValue(
  choice: { action: 'existing' | 'create' | 'skip' },
  existing: string | undefined,
) {
  if (choice.action === 'existing') return existing ?? null;
  if (choice.action === 'create') return CREATE;
  return SKIP;
}
/** A picked menu value back as an action, with `existing` building the choice for a name. */
function fromMenu<T>(value: string, existing: (name: string) => T) {
  return value === CREATE
    ? ({ action: 'create' } as const)
    : value === SKIP
      ? ({ action: 'skip' } as const)
      : existing(value);
}

const candidatesFor = (binding: ExtensionBinding, objects: readonly ObjectView[]) =>
  objects.filter((object) => (object.class ?? 'entity') === binding.class);

function defaultChoice(binding: ExtensionBinding, objects: readonly ObjectView[]): Choice {
  const existing =
    !binding.owned &&
    objects.find(
      (object) =>
        object.nameSingular === (binding.create?.nameSingular ?? binding.key) ||
        object.labelPlural === (binding.create?.labelPlural ?? binding.label) ||
        object.labelSingular === binding.create?.labelSingular,
    );
  return existing
    ? { action: 'existing', objects: [existing.nameSingular] }
    : binding.required && binding.create
      ? { action: 'create' }
      : { action: 'skip' };
}

const fieldCandidates = (object: ObjectView | undefined, rule: Rule) =>
  object?.fields.filter((entry) => !entry.readOnly && bindableField(entry, rule)) ?? [];
/** The existing field a choice names, if it still exists. */
const existingField = (object: ObjectView | undefined, choice: FieldChoice) =>
  choice.action === 'existing'
    ? object?.fields.find((field) => field.name === choice.field)
    : undefined;
export const canCreateField = (binding: ExtensionBinding, rule: Rule) =>
  !!(rule.create || binding.create?.fields.some((entry) => entry.name === rule.key));

function defaultField(binding: ExtensionBinding, rule: Rule, object?: ObjectView): FieldChoice {
  const suggested = fieldCandidates(object, rule).find(
    (entry) =>
      entry.name === (rule.create?.name ?? rule.key) ||
      entry.label === (rule.create?.label ?? rule.label),
  );
  if (suggested && !rule.owned) return { action: 'existing', field: suggested.name };
  return canCreateField(binding, rule) ? { action: 'create' } : { action: 'skip' };
}

export function displayedChoices(
  declarations: ExtensionBinding[],
  objects: readonly ObjectView[],
  choices: ExtensionBindingChoices,
) {
  // An admin's "Don't import" is a dismissal and is sent; a default that
  // imports nothing is left out, so the destination waits for a decision.
  const selected: ExtensionBindingChoices = {};
  for (const binding of declarations) {
    const chosen = choices[binding.key];
    const choice = chosen ?? defaultChoice(binding, candidatesFor(binding, objects));
    if (choice.action === 'skip') {
      if (chosen) selected[binding.key] = choice;
      continue;
    }
    const object =
      choice.action === 'existing'
        ? objects.find((entry) => entry.nameSingular === choice.objects[0])
        : undefined;
    const fields = Object.fromEntries(
      binding.fields.flatMap((rule) => {
        const chosenField = choice.fields?.[rule.key];
        const field = chosenField ?? defaultField(binding, rule, object);
        if (field.action === 'skip' && !chosenField) return [];
        return [[rule.key, field]];
      }),
    );
    selected[binding.key] = { ...choice, fields };
  }
  return selected;
}

/** The extension's own name for one of its values, such as "Open" for `open`. */
const valueLabel = (rule: Rule, value: string) =>
  rule.create?.settings?.options?.find((option) => option.value === value)?.label ??
  value.charAt(0).toUpperCase() + value.slice(1);

/** The workspace option a value goes to, or undefined when none is set. */
function valueTarget(
  choice: FieldChoice,
  value: string,
  options: FieldView['settings']['options'],
  i18n = englishI18n(),
) {
  if (choice.action === 'skip') return undefined;
  const picked = choice.values?.[value];
  if (typeof picked === 'object')
    return { label: translate(i18n)`New option “${picked.label}”`, value: CREATE };
  const name = picked ?? (options?.some((option) => option.value === value) ? value : undefined);
  const option = options?.find((entry) => entry.value === name);
  return name ? { label: option?.label ?? name, value: name } : undefined;
}

const newListLabel = (binding: ExtensionBinding, choice: Choice) =>
  choice.action === 'create'
    ? (choice.labelPlural ?? binding.create?.labelPlural ?? binding.label)
    : binding.label;

function fieldTargetLabel(
  rule: Rule,
  choice: FieldChoice,
  object?: ObjectView,
  i18n = englishI18n(),
) {
  if (choice.action === 'skip') return translate(i18n)`Not imported`;
  if (choice.action === 'create')
    return translate(i18n)`New field “${rule.create?.label ?? rule.label}”`;
  return existingField(object, choice)?.label ?? choice.field;
}

function FieldCounts({ fields }: { fields: Record<string, FieldChoice> }) {
  const counts = { existing: 0, create: 0, skip: 0 };
  for (const choice of Object.values(fields)) counts[choice.action]++;
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {counts.existing ? (
        <Badge tone="quiet">
          {counts.existing} <Trans>existing</Trans>
        </Badge>
      ) : null}
      {counts.create ? (
        <Badge tone="quiet">
          {counts.create} <Trans>new</Trans>
        </Badge>
      ) : null}
      {counts.skip ? (
        <Badge tone="quiet">
          {counts.skip} <Trans>skipped</Trans>
        </Badge>
      ) : null}
    </span>
  );
}

/** Whether a choice still is what was suggested, so the suggestion's reason applies to it. */
function sameDestination(a: Choice | undefined, b: Choice | undefined) {
  if (!a || !b || a.action !== b.action) return false;
  return a.action !== 'existing' || b.action !== 'existing'
    ? true
    : a.objects.join() === b.objects.join();
}
function sameField(a: FieldChoice | undefined, b: FieldChoice | undefined) {
  if (!a || !b || a.action !== b.action) return false;
  if (a.action === 'existing' && b.action === 'existing' && a.field !== b.field) return false;
  const values = (c: FieldChoice) => JSON.stringify(c.action === 'skip' ? {} : (c.values ?? {}));
  return b.action === 'skip' || !b.values || values(a) === values(b);
}

/** The icon of the kind of record a binding imports. */
const BindingIcon = ({ binding }: { binding: ExtensionBinding }) => (
  <ObjectIcon name={binding.create?.nameSingular ?? binding.key} objectClass={binding.class} />
);

/**
 * The approved or proposed plan as text, inside another card: each kind of
 * record and the list it goes to, with its fields.
 */
export function BindingSummary({
  extension,
  declarations,
  choices,
  objects,
  discloseFields = false,
}: {
  /** The extension's display name, heading the column of its fields. */
  extension: string;
  declarations: ExtensionBinding[];
  choices: ExtensionBindingChoices;
  objects: readonly ObjectView[];
  discloseFields?: boolean;
}) {
  const { t } = useLingui();
  return (
    <MappingList label={t`Where data goes`} plain>
      {declarations.map((binding) => {
        const choice = choices[binding.key];
        return choice ? (
          <SummaryCard
            key={binding.key}
            extension={extension}
            binding={binding}
            choice={choice}
            objects={objects}
            discloseFields={discloseFields}
          />
        ) : null;
      })}
    </MappingList>
  );
}

/** Where one kind of record goes, as text. */
function SummaryDestination({
  binding,
  choice,
  objects,
}: {
  binding: ExtensionBinding;
  choice: Choice;
  objects: readonly ObjectView[];
}) {
  if (choice.action === 'skip')
    return (
      <Destination>
        <Trans>Not imported</Trans>
      </Destination>
    );
  if (choice.action === 'create')
    return (
      <Destination
        icon={<BindingIcon binding={binding} />}
        badge={
          <Badge tone="success">
            <Trans>New</Trans>
          </Badge>
        }
      >
        {newListLabel(binding, choice)}
      </Destination>
    );
  return (
    <Destination
      icon={
        choice.objects.length === 1 ? (
          <ObjectIcon name={choice.objects[0] ?? ''} objectClass={binding.class} />
        ) : undefined
      }
    >
      {choice.objects
        .map((name) => objectByName({ objects: [...objects] }, name)?.labelPlural ?? name)
        .join(', ')}
    </Destination>
  );
}

function SummaryCard({
  extension,
  binding,
  choice,
  objects,
  discloseFields,
}: {
  extension: string;
  binding: ExtensionBinding;
  choice: Choice;
  objects: readonly ObjectView[];
  discloseFields: boolean;
}) {
  const { t } = useLingui();
  const object =
    choice.action === 'existing' && choice.objects.length === 1
      ? objects.find((entry) => entry.nameSingular === choice.objects[0])
      : undefined;
  const fields = choice.action === 'skip' ? {} : (choice.fields ?? {});
  const rows = binding.fields.filter((rule) => fields[rule.key]);
  const fieldMap = rows.length ? (
    <FieldMap from={extension} to={object?.labelPlural ?? newListLabel(binding, choice)}>
      {rows.map((rule) => (
        <SummaryField
          key={rule.key}
          rule={rule}
          choice={fields[rule.key] as FieldChoice}
          object={object}
        />
      ))}
    </FieldMap>
  ) : null;
  return (
    <MappingCard
      icon={<BindingIcon binding={binding} />}
      title={binding.label}
      destination={<SummaryDestination binding={binding} choice={choice} objects={objects} />}
    >
      {fieldMap && discloseFields ? (
        <MappingDisclosure label={t`Field mappings`} summary={<FieldCounts fields={fields} />}>
          {fieldMap}
        </MappingDisclosure>
      ) : (
        fieldMap
      )}
    </MappingCard>
  );
}

/** One field as text, then its values when it maps them onto an existing field. */
function SummaryField({
  rule,
  choice,
  object,
}: {
  rule: Rule;
  choice: FieldChoice;
  object?: ObjectView;
}) {
  const { t, i18n } = useLingui();
  const options = existingField(object, choice)?.settings.options;
  return (
    <>
      <FieldMapRow label={rule.label}>{fieldTargetLabel(rule, choice, object, i18n)}</FieldMapRow>
      {choice.action === 'existing'
        ? (rule.values ?? []).map((value) => (
            <FieldMapRow key={value} label={valueLabel(rule, value)} nested>
              {valueTarget(choice, value, options, i18n)?.label ?? t`Not set`}
            </FieldMapRow>
          ))
        : null}
    </>
  );
}

/** The form: one card per kind of record, each with where it goes and, folded, its fields. */
export function BindingFields({
  extension,
  declarations,
  choices,
  objects,
  issues,
  suggested,
  reasons,
  onChange,
}: {
  /** The extension's display name, for the plain-words copy. */
  extension: string;
  declarations: ExtensionBinding[];
  choices: ExtensionBindingChoices;
  objects: readonly ObjectView[];
  issues: BindingReviewIssue[];
  /** What the extension suggested; its reasons show only while a choice still matches. */
  suggested?: ExtensionBindingChoices;
  reasons?: Record<string, string>;
  onChange: (key: string, choice: Choice) => void;
}) {
  const { t } = useLingui();
  return (
    <MappingList label={t`Where ${extension} saves data`}>
      {declarations.map((binding) => (
        <BindingCard
          key={binding.key}
          extension={extension}
          binding={binding}
          choice={choices[binding.key] ?? defaultChoice(binding, candidatesFor(binding, objects))}
          objects={objects}
          issues={issues.filter((issue) => issue.binding === binding.key)}
          suggested={suggested?.[binding.key]}
          reasons={reasons ?? {}}
          onChange={(choice) => onChange(binding.key, choice)}
        />
      ))}
    </MappingList>
  );
}

function BindingCard({
  extension,
  binding,
  choice,
  objects,
  issues,
  suggested,
  reasons,
  onChange,
}: {
  extension: string;
  binding: ExtensionBinding;
  choice: Choice;
  objects: readonly ObjectView[];
  issues: BindingReviewIssue[];
  suggested?: Choice;
  reasons: Record<string, string>;
  onChange: (choice: Choice) => void;
}) {
  const { t, i18n } = useLingui();
  const candidates = candidatesFor(binding, objects);
  const object =
    choice.action === 'existing' && choice.objects.length === 1
      ? candidates.find((entry) => entry.nameSingular === choice.objects[0])
      : undefined;
  const many = binding.class === 'event' && binding.access === 'read';
  const fields = Object.fromEntries(
    binding.fields.map((rule) => [
      rule.key,
      (choice.action === 'skip' ? undefined : choice.fields?.[rule.key]) ??
        defaultField(binding, rule, object),
    ]),
  ) as Record<string, FieldChoice>;
  // A field that needs a choice, or that the server flagged, opens the list.
  const attention =
    issues.some((issue) => issue.field) ||
    binding.fields.some((rule) => rule.required && fields[rule.key]?.action === 'skip');
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const label = binding.label.toLowerCase();
  const suggestedFields = suggested && suggested.action !== 'skip' ? suggested.fields : undefined;

  const options: PickerOption[] = [
    ...candidates
      .filter(
        (entry) =>
          !binding.owned ||
          (choice.action === 'existing' && entry.nameSingular === choice.objects[0]),
      )
      .map((entry) => ({
        value: entry.nameSingular,
        label: entry.labelPlural,
        content: (
          <IconLabel icon={objectIcon(entry.nameSingular, binding.class)}>
            {entry.labelPlural}
          </IconLabel>
        ),
      })),
    ...extraOptions(binding.create && t`New list: ${binding.create.labelPlural}`, true, i18n),
  ];
  const destination = many ? (
    <SelectMenu
      multiple
      fill
      label={t`Event types ${extension} reads`}
      placeholder={t`Choose event types`}
      options={options.filter((option) => option.value !== CREATE && option.value !== SKIP)}
      value={choice.action === 'existing' ? choice.objects : []}
      onChange={(names) =>
        onChange(names.length ? { action: 'existing', objects: names } : { action: 'skip' })
      }
    />
  ) : (
    <SelectMenu
      fill
      label={t`Where ${label} go`}
      placeholder={t`Choose a list`}
      options={options}
      value={menuValue(choice, choice.action === 'existing' ? choice.objects[0] : undefined)}
      onChange={(value) =>
        onChange(fromMenu(value, (name) => ({ action: 'existing', objects: [name] }) as const))
      }
    />
  );

  const create = choice.action === 'create' && binding.create ? choice : undefined;
  const editable = choice.action === 'skip' ? undefined : choice;
  const newList = binding.create;
  const showFields =
    editable && (object || editable.action === 'create') && binding.fields.length > 0;
  const describedFields = binding.fields.filter((rule) => rule.description);
  const destinationReason = sameDestination(choice, suggested) ? reasons[binding.key] : undefined;
  const fieldReasons = new Map<string, string[]>();
  if (showFields) {
    for (const rule of binding.fields) {
      if (!sameField(fields[rule.key], suggestedFields?.[rule.key])) continue;
      const reason = reasons[`${binding.key}.${rule.key}`];
      if (!reason) continue;
      const labels = fieldReasons.get(reason);
      if (labels) labels.push(rule.label);
      else fieldReasons.set(reason, [rule.label]);
    }
  }
  const notes = [
    create && newList ? (
      <Button
        key="create"
        variant="ghost"
        size="small"
        onClick={() => setRenaming(!renaming)}
        aria-expanded={renaming}
      >
        {renaming ? t`Done editing API names` : t`Edit list API names`}
      </Button>
    ) : null,
    create && newList && renaming ? (
      <Row key="rename">
        <Label quiet>
          <Trans>API name</Trans>
          <Input
            placeholder={newList.nameSingular}
            value={create.nameSingular ?? ''}
            onChange={(event) =>
              onChange({ ...create, nameSingular: event.target.value || undefined })
            }
          />
        </Label>
        <Label quiet>
          <Trans>Plural API name</Trans>
          <Input
            placeholder={newList.namePlural}
            value={create.namePlural ?? ''}
            onChange={(event) =>
              onChange({ ...create, namePlural: event.target.value || undefined })
            }
          />
        </Label>
      </Row>
    ) : null,
    ...issues
      .filter((issue) => !issue.field)
      .map((issue) => (
        <Notice key={issue.message} error>
          <Trans>Check this mapping. Choose an available destination or a compatible field.</Trans>
          <details>
            <summary>
              <Trans>Technical details</Trans>
            </summary>
            <bdi dir="auto">{issue.message}</bdi>
          </details>
        </Notice>
      )),
  ].filter(Boolean);

  return (
    <MappingCard
      icon={<BindingIcon binding={binding} />}
      title={binding.label}
      description={binding.description}
      destination={destination}
      note={notes.length ? notes : undefined}
    >
      {/* A new list's fields can be renamed away or skipped too, so they stay editable. */}
      {showFields ? (
        <MappingDisclosure
          label={t`Adjust fields`}
          summary={<FieldCounts fields={fields} />}
          open={open || attention}
          onToggle={setOpen}
        >
          <FieldMap from={extension} to={object?.labelPlural ?? newListLabel(binding, choice)}>
            {binding.fields.flatMap((rule) =>
              fieldRows({
                i18n,
                binding,
                rule,
                object,
                selected: fields[rule.key] as FieldChoice,
                issues: issues.filter((issue) => issue.field === rule.key),
                update: (next) =>
                  onChange({ ...editable, fields: { ...editable.fields, [rule.key]: next } }),
              }),
            )}
          </FieldMap>
          {describedFields.length ? (
            <div className="mt-2">
              <MappingDisclosure label={t`About these fields`} subtle>
                <dl className="space-y-2 px-2.5 text-sm">
                  {describedFields.map((rule) => (
                    <div key={rule.key}>
                      <dt className="font-medium">{rule.label}</dt>
                      <dd className="text-muted-foreground">{rule.description}</dd>
                    </div>
                  ))}
                </dl>
              </MappingDisclosure>
            </div>
          ) : null}
        </MappingDisclosure>
      ) : null}
      {destinationReason || fieldReasons.size ? (
        <MappingDisclosure label={t`Why these suggestions?`} subtle>
          <dl className="space-y-2 px-2.5 text-sm">
            {destinationReason ? (
              <div>
                <dt className="font-medium">
                  <Trans>Destination</Trans>
                </dt>
                <dd className="text-muted-foreground">{destinationReason}</dd>
              </div>
            ) : null}
            {[...fieldReasons].map(([reason, labels]) => (
              <div key={reason}>
                <dt className="font-medium">{labels.join(', ')}</dt>
                <dd className="text-muted-foreground">{reason}</dd>
              </div>
            ))}
          </dl>
        </MappingDisclosure>
      ) : null}
    </MappingCard>
  );
}

/** One field's row, then a nested row per value it maps, such as each status. */
function fieldRows({
  i18n,
  binding,
  rule,
  object,
  selected,
  issues,
  update,
}: {
  i18n: I18n;
  binding: ExtensionBinding;
  rule: Rule;
  object: ObjectView | undefined;
  selected: FieldChoice;
  issues: BindingReviewIssue[];
  update: (next: FieldChoice) => void;
}) {
  const candidates = fieldCandidates(object, rule);
  const target =
    selected.action === 'existing'
      ? candidates.find((entry) => entry.name === selected.field)
      : undefined;
  const newLabel = rule.create?.label ?? rule.label;
  const options: PickerOption[] = [
    ...candidates
      .filter((entry) => !rule.owned || entry === target)
      .map((entry) => ({ value: entry.name, label: entry.label })),
    ...extraOptions(
      canCreateField(binding, rule)
        ? newLabel === rule.label
          ? i18n._(msg`New field`)
          : i18n._(msg`New field: ${newLabel}`)
        : undefined,
      true,
      i18n,
    ),
  ];
  const rows = [
    <FieldMapRow
      key={rule.key}
      label={rule.label}
      error={
        issues.length
          ? issues.map((issue) => (
              <Notice key={issue.message} error>
                <Trans>
                  Check this mapping. Choose an available destination or a compatible field.
                </Trans>
                <details>
                  <summary>
                    <Trans>Technical details</Trans>
                  </summary>
                  <bdi dir="auto">{issue.message}</bdi>
                </details>
              </Notice>
            ))
          : undefined
      }
    >
      <SelectMenu
        fill
        size="small"
        label={rule.label}
        placeholder={i18n._(msg`Choose a field`)}
        options={options}
        value={menuValue(selected, selected.action === 'existing' ? selected.field : undefined)}
        onChange={(value) =>
          update(fromMenu(value, (field) => ({ action: 'existing', field }) as const))
        }
      />
    </FieldMapRow>,
  ];
  // A new field gets the extension's own options; only an existing one needs its values matched.
  if (selected.action !== 'existing') return rows;
  const fieldOptions = target?.settings.options ?? [];
  for (const value of rule.values ?? []) {
    const name = valueLabel(rule, value);
    const current = valueTarget(selected, value, fieldOptions, i18n);
    rows.push(
      <FieldMapRow key={`${rule.key}.${value}`} label={name} nested>
        <SelectMenu
          fill
          size="small"
          label={`${rule.label}: ${name}`}
          placeholder={i18n._(msg`Choose an option`)}
          options={[
            ...fieldOptions.map((option) => ({ value: option.value, label: option.label })),
            ...extraOptions(i18n._(msg`Add “${name}” as an option`), false, i18n),
          ]}
          value={current?.value ?? null}
          onChange={(picked) =>
            update({
              ...selected,
              values: {
                ...selected.values,
                [value]: picked === CREATE ? { value, label: name } : picked,
              },
            })
          }
        />
      </FieldMapRow>,
    );
  }
  return rows;
}
