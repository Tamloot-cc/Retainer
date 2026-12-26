import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  type FieldView,
  isInverseRelation,
  isMemberSet,
  type ObjectView,
  TEXT_FIELD_FORMATS,
  type TextFieldFormat,
} from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isolate } from '../../locales/format.js';
import {
  Badge,
  Check,
  Code,
  Muted,
  Notice,
  Property,
  PropertyList,
  Row,
  Section,
  Sheet,
  Stack,
  Switch,
  TextButton,
} from '../../ui/index.js';
import { NativeSelect } from '../../ui/native-select.js';
import { recordWriteFailure } from '../records/words.js';
import { useAgentView } from '../view.js';
import { CORE_ROLE_TEXT, FieldTypeLabel, OWNERS, OwnerBadge } from './schema-labels.js';
import {
  canRollUpEvents,
  cardinality,
  isManyRelation,
  relationEnds,
  textFormatLabel,
} from './schema-model.js';

/** The flags shown as table columns and, in words, in the field sheet. */
export const FLAGS: {
  label: ReturnType<typeof msg>;
  on: (f: FieldView) => boolean;
  yes: ReturnType<typeof msg>;
  no: ReturnType<typeof msg>;
}[] = [
  {
    label: msg`Required`,
    on: (f) => !f.isNullable,
    yes: msg`Every record must have a value`,
    no: msg`Can be empty`,
  },
  {
    label: msg`Unique`,
    on: (f) => f.isUnique,
    yes: msg`No two records can share a value`,
    no: msg`Values can repeat`,
  },
  {
    label: msg`Filterable`,
    on: (f) => f.isFilterable,
    yes: msg`Lists can be filtered by it`,
    no: msg`Not offered as a filter`,
  },
  {
    label: msg`Searchable`,
    on: (f) => f.isSearchable,
    yes: msg`Included in keyword search`,
    no: msg`Not searched`,
  },
];

export function FieldSheet({
  object,
  field,
  onClose,
  onNavigate,
}: {
  object: ObjectView;
  field: FieldView;
  onClose: () => void;
  onNavigate: (object: string, field?: string) => void;
}) {
  const { t } = useLingui();
  return (
    <Sheet
      eyebrow={t`${isolate(object.labelSingular)} · field`}
      title={field.label}
      description={t`Definition of the ${isolate(field.label)} field`}
      onClose={onClose}
      getReturnFocus={() =>
        Array.from(
          document.querySelectorAll<HTMLButtonElement>(
            `[data-schema-field="${CSS.escape(field.name)}"] button`,
          ),
        ).find((button) => button.getClientRects().length > 0) ?? null
      }
    >
      <FieldDetails object={object} field={field} onNavigate={onNavigate} editable />
    </Sheet>
  );
}

export function FieldDetails({
  object,
  field,
  onNavigate,
  editable = false,
}: {
  object: ObjectView;
  field: FieldView;
  onNavigate: (object: string, field?: string) => void;
  editable?: boolean;
}) {
  const { t, i18n } = useLingui();
  const { schema } = useWorkspace();
  const agentView = useAgentView();
  const s = field.settings;
  const { target, targets, inverse } = relationEnds(field, schema.objects);
  const flags = [
    ...FLAGS.map((f) => ({ ...f, on: f.on(field) })),
    {
      label: msg`Read only`,
      on: field.readOnly,
      yes:
        isInverseRelation(field) && target && inverse
          ? msg`The inverse side; write ${target.labelSingular} → ${inverse.label} instead`
          : msg`Filled in by Retainer`,
      no: msg`Agents and people can write it`,
    },
  ];
  return (
    <>
      {field.description ? <Muted>{field.description}</Muted> : null}
      <Section title={t`Definition`}>
        <PropertyList>
          {agentView ? (
            <Property label={t`API name`}>
              <Code>{field.name}</Code>
            </Property>
          ) : null}
          <Property label={t`Type`}>
            <FieldTypeLabel field={field} />
          </Property>
          {field.type === 'member' ? (
            <Property label={t`Holds`}>
              {isMemberSet(field) ? t`Several members` : t`One member`}{' '}
              <Muted>
                <Trans>Someone in this workspace</Trans>
              </Muted>
            </Property>
          ) : null}
          {field.type === 'text' ? (
            <Property label={t`Format`}>
              <TextFormatSetting object={object} field={field} editable={editable} />
            </Property>
          ) : null}
          <Property label={t`Owner`}>
            <Row>
              <OwnerBadge owner={field.owner} quiet />
              <Muted>{i18n._(OWNERS[field.owner].hint)}</Muted>
            </Row>
          </Property>
          {field.name === object.labelField ? (
            <Property label={t`Label field`}>
              <Trans>Names {object.labelPlural} wherever they are referenced</Trans>
            </Property>
          ) : null}
          {field.coreRole ? (
            <Property label={t`Core field`}>{i18n._(CORE_ROLE_TEXT[field.coreRole])}</Property>
          ) : field.isProtected ? (
            <Property label={t`Protected`}>
              <Trans>Retainer depends on it. It can be renamed but not deleted.</Trans>
            </Property>
          ) : null}
          {s.maxValues ? <Property label={t`Most values`}>{s.maxValues}</Property> : null}
          {agentView && field.universalId ? (
            <Property label={t`Universal ID`}>
              <Code>{field.universalId}</Code>
            </Property>
          ) : null}
        </PropertyList>
      </Section>
      {field.type === 'relation' ? (
        <Section title={t`Relation`}>
          <PropertyList>
            <Property label={t`Links to`}>
              {targets.length ? (
                <Row>
                  {/* "Companies, People or Deals" */}
                  {targets.map(({ name, object: t }, i) => (
                    <Fragment key={name}>
                      {i && i === targets.length - 1 ? (
                        <Muted>
                          <Trans>or</Trans>
                        </Muted>
                      ) : null}
                      <span className="inline-flex items-center">
                        {t ? (
                          <TextButton onClick={() => onNavigate(t.nameSingular)}>
                            {t.labelPlural}
                          </TextButton>
                        ) : (
                          <Code>{name}</Code>
                        )}
                        {i < targets.length - 2 ? <Muted>,</Muted> : null}
                      </span>
                    </Fragment>
                  ))}
                </Row>
              ) : (
                <Code>
                  <Trans>unknown</Trans>
                </Code>
              )}
            </Property>
            <Property label={t`Cardinality`}>
              {cardinality(
                object,
                targets.flatMap((t) => (t.object ? [t.object] : [])),
                isManyRelation(field),
                i18n,
              )}
            </Property>
            {targets.length > 1 ? (
              <Property label={t`Polymorphic`}>
                <Trans>
                  Links records of any of these objects. There is no field on the other side: filter
                  on this field to find what links to a record.
                </Trans>
              </Property>
            ) : null}
            <Property label={t`Side`}>
              {isInverseRelation(field)
                ? t`Inverse: derived from the other side, read only`
                : t`Owning: written here`}
            </Property>
            {s.inverseField ? (
              <Property label={t`Other side`}>
                {target && inverse ? (
                  <TextButton onClick={() => onNavigate(target.nameSingular, inverse.name)}>
                    {target.labelSingular} → {inverse.label}
                  </TextButton>
                ) : (
                  <Code>{s.inverseField}</Code>
                )}
              </Property>
            ) : null}
            {canRollUpEvents(object, field) ? (
              <Property label={t`Roll up events`}>
                {editable ? (
                  <RollUpEventsSwitch object={object} field={field} />
                ) : field.settings.rollUpEvents ? (
                  t`Enabled`
                ) : (
                  t`Off`
                )}
              </Property>
            ) : null}
            {s.onDelete ? (
              <Property label={t`If target is deleted`}>
                {s.onDelete === 'cascade'
                  ? t`Delete the ${object.labelSingular} too`
                  : t`Clear this link`}
              </Property>
            ) : null}
          </PropertyList>
        </Section>
      ) : null}
      {s.options ? (
        <Section title={t`Options (${s.options.length})`}>
          {s.options.length && !agentView ? (
            <Row>
              {s.options.map((o) => (
                <Badge key={o.value}>{o.label}</Badge>
              ))}
            </Row>
          ) : s.options.length ? (
            <PropertyList>
              {s.options.map((o) => (
                <Property key={o.value} label={o.label}>
                  <Code>{o.value}</Code>
                </Property>
              ))}
            </PropertyList>
          ) : (
            <Muted>
              <Trans>No options yet</Trans>
            </Muted>
          )}
        </Section>
      ) : null}
      <Section title={t`Behaviour`}>
        <PropertyList>
          {flags.map((f) => (
            <Property key={f.label.id} label={i18n._(f.label)}>
              <Row>
                <Check value={f.on} />
                <Muted>{i18n._(f.on ? f.yes : f.no)}</Muted>
              </Row>
            </Property>
          ))}
        </PropertyList>
      </Section>
    </>
  );
}

function TextFormatSetting({
  object,
  field,
  editable,
}: {
  object: ObjectView;
  field: FieldView;
  editable: boolean;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const format = field.settings.format ?? 'plain';
  const change = useMutation({
    mutationFn: async (format: TextFieldFormat) => {
      const result = await api.proposeSchemaChange([
        { op: 'update_field', object: object.nameSingular, field: field.name, format },
      ]);
      if (result.status === 'failed') throw new Error('schema_change_failed');
      if (result.status === 'proposed') throw new Error('This change is waiting for approval.');
      await client.invalidateQueries({ queryKey: [session.workspace.id] });
    },
  });
  if (!editable || object.class === 'calendar' || !canMutate(session, 'schema:write')) {
    return textFormatLabel(format, i18n);
  }
  return (
    <Stack gap="small">
      <NativeSelect
        aria-label={t`Format`}
        className="w-fit"
        controlSize="small"
        value={change.isPending ? change.variables : format}
        disabled={change.isPending}
        onChange={(event) => change.mutate(event.target.value as TextFieldFormat)}
      >
        {TEXT_FIELD_FORMATS.map((format) => (
          <option key={format} value={format}>
            {textFormatLabel(format, i18n)}
          </option>
        ))}
      </NativeSelect>
      {change.error ? <Notice error>{i18n._(recordWriteFailure(change.error))}</Notice> : null}
    </Stack>
  );
}

/**
 * Turns event rollup on or off for an owning relation field, as an
 * `update_field` change: additive, so it applies without review. Read only
 * without `schema:write`.
 */
export function RollUpEventsSwitch({ object, field }: { object: ObjectView; field: FieldView }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace(),
    client = useQueryClient();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const on = field.settings.rollUpEvents === true;
  const allowed = canMutate(session, 'schema:write');
  async function change(next: boolean) {
    setBusy(true);
    setError('');
    try {
      const result = await api.proposeSchemaChange([
        { op: 'update_field', object: object.nameSingular, field: field.name, rollUpEvents: next },
      ]);
      if (result.status === 'failed')
        setError(t`Couldn’t make this change. Reload to see the latest version.`);
      else if (result.status === 'proposed') setError(t`Proposed: it applies once approved`);
      await client.invalidateQueries({ queryKey: [session.workspace.id] });
    } catch (e) {
      setError(i18n._(recordWriteFailure(e)));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Stack gap="small">
      {allowed ? (
        <Switch
          aria-label={t`Roll up events`}
          checked={on}
          disabled={busy}
          onChange={(e) => void change(e.target.checked)}
          label={on ? t`On` : t`Off`}
          truncate
        />
      ) : (
        <Check value={on} />
      )}
      <Muted small>
        <Trans>
          Its events also appear on the record it points to. Reassigning it moves old events too.
        </Trans>
      </Muted>
      {error ? <Notice error>{error}</Notice> : null}
    </Stack>
  );
}
