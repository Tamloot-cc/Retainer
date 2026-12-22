import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import {
  type DiffFieldRef,
  type DiffObjectRef,
  type DiffTargetLabel,
  type FieldView,
  isInverseRelation,
  isMemberSet,
  type ObjectCalendar,
  type ObjectView,
  relationTargets,
  SCHEMA_CHANGE_STATUSES,
  type SchemaChangeStatus,
  type SchemaDiffField,
  type SchemaDiffOperation,
  type SchemaOperation,
} from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { useWorkspace } from '../../api/client.js';
import { joinOr, joinWords } from '../../fields/common.js';
import { fields, fieldTypeLabel } from '../../fields/index.js';
import type { DiagramEdge } from '../../ui/index.js';
import { englishI18n } from '../records/words.js';
import { schemaChangesQuery } from '../review/queries.js';
import { objectByName } from '../state.js';

/**
 * A page of schema changes. The counts in the tab and top bar read `total`
 * from the first page, so opening the history reuses them; the proposed
 * first page is the review inbox's query too.
 */
export function useSchemaChanges(status?: SchemaChangeStatus, cursor?: string, limit?: number) {
  const { session } = useWorkspace();
  return useQuery(schemaChangesQuery(session.workspace.id, status, cursor, limit));
}

/** A second line under the type: what the settings add to it. */
export function typeDetail(field: FieldView, objects: ObjectView[], i18n: I18n = englishI18n()) {
  const s = field.settings;
  if (field.type === 'select' || field.type === 'multi_select') {
    const n = s.options?.length ?? 0;
    return t(i18n)`${plural(n, { one: '# option', other: '# options' })}`;
  }
  if (field.type === 'relation') {
    const many = isManyRelation(field);
    const names = relationEnds(field, objects).targets.map(({ name, object }) =>
      object ? (many ? object.labelPlural : object.labelSingular) : name,
    );
    const targets = joinOr(names, i18n.locale) || t(i18n)`unknown object`;
    return many ? t(i18n)`Many ${targets}` : t(i18n)`One ${targets}`;
  }
  if (isMemberSet(field)) return t(i18n)`Several members`;
  if (s.maxValues) return t(i18n)`Up to ${s.maxValues}`;
  return null;
}

/** Whether a field matches the field filter: label, API name or type. */
export function matchesField(field: FieldView, query: string, i18n = englishI18n()) {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [
    field.label,
    field.name,
    fields[field.type].label,
    fieldTypeLabel(field.type, i18n),
    field.type,
  ].some((v) => v.toLowerCase().includes(q));
}

/**
 * A relation field's target objects (one, or several for a polymorphic
 * relation), each `null` when it no longer exists; `target` is the only one,
 * if there is exactly one; and, when it exists, the field on the other side.
 */
export function relationEnds(field: FieldView, objects: ObjectView[]) {
  const targets = relationTargets(field).map((name) => ({
    name,
    object: objectByName({ objects }, name),
  }));
  const target = targets.length === 1 ? (targets[0]?.object ?? null) : null;
  const inverse = target?.fields.find((f) => f.name === field.settings.inverseField);
  return { target, targets, inverse };
}

/**
 * "Each person has one company", or "… has many people" for the many side;
 * "Each deal has one company or person" for a polymorphic relation.
 */
export function cardinality(
  object: ObjectView,
  target: ObjectView | readonly ObjectView[] | null,
  many: boolean,
  i18n: I18n = englishI18n(),
) {
  const targets = target === null ? [] : 'nameSingular' in target ? [target] : target;
  const names = targets.map((t) => (many ? t.labelPlural : t.labelSingular));
  const label = joinOr(names, i18n.locale) || (many ? t(i18n)`records` : t(i18n)`record`);
  const what = many ? t(i18n)`many ${label}` : t(i18n)`one ${label}`;
  return t(i18n)`Each ${object.labelSingular} has ${what}`;
}

/**
 * Whether a field can roll up events: the owning side of a relation on an
 * entity. Events attached to a record then also show on the record it points
 * to. Inverse fields and event types can't.
 */
export const canRollUpEvents = (object: Pick<ObjectView, 'class'>, field: FieldView) =>
  field.type === 'relation' && !isInverseRelation(field) && object.class === 'entity';

/** Whether each record holds many related records here: a set, or an inverse list. */
export const isManyRelation = (f: FieldView) =>
  f.settings.relationCardinality === 'one_to_many' ||
  f.settings.relationCardinality === 'many_to_many';
const isOwning = (f: FieldView) => !isInverseRelation(f);

/**
 * Every relation once, as a line from its owning field (the side that is
 * written) to the inverse. A relation has a field on each side (Person →
 * Company and Company → People): it is drawn from the owning field, and from
 * an inverse field only when that other side is missing. A many-to-many
 * relation (Deal → Contacts and Person → Deals) has a "many" end at both.
 * A polymorphic relation (Deal → Customer, a company or a person) has a line
 * to each object it allows. Objects that no longer exist are left out.
 */
export function relationEdges(objects: ObjectView[], i18n: I18n = englishI18n()): DiagramEdge[] {
  return objects.flatMap((object) =>
    object.fields.flatMap((field): DiagramEdge[] => {
      if (field.type !== 'relation') return [];
      const { target, targets, inverse } = relationEnds(field, objects);
      const bothMany = field.settings.relationCardinality === 'many_to_many';
      if (targets.length > 1) {
        // Polymorphic: a line to each allowed object, which has no field back.
        const allowed = targets.flatMap((t) => (t.object ? [t.object] : []));
        const sentence = `${field.label}: ${cardinality(object, allowed, bothMany, i18n)}.`;
        return allowed.map((dest) => ({
          id: `${object.nameSingular}.${field.name}:${dest.nameSingular}`,
          from: { node: object.nameSingular, row: field.name },
          to: { node: dest.nameSingular },
          ...(bothMany ? { toEnd: 'many' as const } : {}),
          description: `${sentence} ${cardinality(dest, object, true, i18n)}.`,
        }));
      }
      if (!target || (!isOwning(field) && inverse && isOwning(inverse))) return [];
      const own = { node: object.nameSingular, row: field.name },
        other = { node: target.nameSingular, row: inverse?.name };
      const [source, dest] = isOwning(field) ? [object, target] : [target, object];
      return [
        {
          id: `${object.nameSingular}.${field.name}`,
          ...(isOwning(field) ? { from: own, to: other } : { from: other, to: own }),
          ...(bothMany ? { toEnd: 'many' as const } : {}),
          description: `${field.label}: ${cardinality(source, dest, bothMany, i18n)}. ${cardinality(dest, source, true, i18n)}.`,
        },
      ];
    }),
  );
}

/** The diagram's stand-in for "any entity", which an event's `about` link can name (C4). */
export const ANY_RECORD_NODE = '__any_record';
/** The row each event type's card gives its `about` link. */
export const ABOUT_ROW = 'about';

/**
 * Each event type's `about` link: one dashed line from its About row to "any
 * entity". It is built in, not a relation field, so it never names an object.
 */
export function aboutEdges(objects: ObjectView[], i18n: I18n = englishI18n()): DiagramEdge[] {
  return objects
    .filter((o) => o.class === 'event')
    .map((o) => ({
      id: `${o.nameSingular}.${ABOUT_ROW}`,
      from: { node: o.nameSingular, row: ABOUT_ROW },
      to: { node: ANY_RECORD_NODE },
      toEnd: 'many' as const,
      dashed: true,
      description: t(i18n)`About: each ${o.labelSingular} can be about any number of entities.`,
    }));
}

export function parseStatus(value: string | undefined): SchemaChangeStatus | undefined {
  return SCHEMA_CHANGE_STATUSES.find((s) => s === value);
}

export { relativeTime } from '../../ui/entry.js';

/**
 * Each field flag: its name as a property, and the words for turning it on
 * and off. "Required" reads the opposite way to `isNullable`.
 */
const FLAGS: Record<
  string,
  { name: MessageDescriptor; words: [MessageDescriptor, MessageDescriptor]; inverted?: boolean }
> = {
  isNullable: { name: msg`Required`, words: [msg`can be empty`, msg`required`], inverted: true },
  isUnique: { name: msg`Unique`, words: [msg`unique`, msg`not unique`] },
  isFilterable: { name: msg`Filterable`, words: [msg`filterable`, msg`not filterable`] },
  isSearchable: { name: msg`Searchable`, words: [msg`searchable`, msg`not searchable`] },
  rollUpEvents: {
    name: msg`Rolls up events`,
    words: [msg`roll up events`, msg`stop rolling up events`],
  },
};
const FLAG_WORDS = Object.fromEntries(Object.entries(FLAGS).map(([k, f]) => [k, f.words]));
/** A field type's name in words, or the raw type when this app doesn't know it. */
const typeLabel = (type: string, i18n: I18n) => fieldTypeLabel(type, i18n);
export const textFormatLabel = (format: unknown, i18n = englishI18n()) =>
  format === 'markdown' ? t(i18n)`Markdown` : t(i18n)`Plain text`;
function calendarDescription(calendar: ObjectCalendar, i18n: I18n) {
  const parts = [t(i18n)`Start` + ' · ' + calendar.start];
  if (calendar.end) parts.push(t(i18n)`End` + ' · ' + calendar.end);
  if (calendar.duration) {
    const unit = calendar.duration.unit === 'hours' ? t(i18n)`Hours` : t(i18n)`Minutes`;
    parts.push(t(i18n)`Duration` + ' · ' + calendar.duration.field + ' (' + unit + ')');
  }
  if (calendar.entry) parts.push(t(i18n)`Calendar entry` + ' · ' + calendar.entry);
  if (calendar.blocks)
    parts.push(
      t(i18n)`Blocks the time of` +
        ' · ' +
        ('field' in calendar.blocks ? calendar.blocks.field : calendar.blocks.member),
    );
  if (calendar.hide)
    parts.push(
      t(i18n)`Status values to hide` +
        ' · ' +
        calendar.hide.field +
        ' (' +
        calendar.hide.values.join(', ') +
        ')',
    );
  return parts.join(' · ');
}

/**
 * One schema operation in words, with labels from the current schema where
 * the object or field still exists ("Add option “Collaborator” to Person →
 * Relationship"). Unknown shapes fall back to the operation name.
 */
export function describeOperation(
  op: SchemaOperation,
  objects: ObjectView[],
  i18n: I18n = englishI18n(),
) {
  const obj = (name: string) => objectByName({ objects }, name)?.labelSingular ?? name;
  const fld = (object: string, field: string) =>
    `${obj(object)} → ${objectByName({ objects }, object)?.fields.find((f) => f.name === field)?.label ?? field}`;
  const quote = (v: unknown) => `“${String(v)}”`;
  switch (op.op) {
    case 'create_object': {
      const n = op.object.fields?.length ?? 0;
      const name = op.object.labelSingular || op.object.nameSingular;
      return n
        ? t(i18n)`Add object ${name} with ${plural(n, { one: '# field', other: '# fields' })}`
        : t(i18n)`Add object ${name}`;
    }
    case 'update_object': {
      const parts = [
        op.labelSingular !== undefined && t(i18n)`singular label ${quote(op.labelSingular)}`,
        op.labelPlural !== undefined && t(i18n)`plural label ${quote(op.labelPlural)}`,
        op.summaryFields &&
          (op.summaryFields.length
            ? t(i18n)`record summary ${op.summaryFields.join(', ')}`
            : t(i18n)`clear record summary`),
        op.calendar !== undefined &&
          (op.calendar ? calendarDescription(op.calendar, i18n) : t(i18n)`Remove from calendar`),
        op.labelField !== undefined && t(i18n)`label field ${op.labelField}`,
        op.description !== undefined &&
          (op.description
            ? t(i18n)`description ${quote(op.description)}`
            : t(i18n)`clear description`),
      ].filter(Boolean);
      return t(i18n)`Change ${obj(op.object)}: ${parts.join(', ') || t(i18n)`no changes`}`;
    }
    case 'rename_object':
      return t(i18n)`Rename object ${obj(op.object)} to ${op.nameSingular} / ${op.namePlural}`;
    case 'delete_object':
      return t(i18n)`Delete object ${obj(op.object)}`;
    case 'create_field': {
      const type = typeLabel(op.field.type, i18n);
      return t(i18n)`Add field ${op.field.label || op.field.name} (${type}) to ${obj(op.object)}`;
    }
    case 'update_field': {
      const parts = [
        op.label !== undefined && t(i18n)`label ${quote(op.label)}`,
        op.type !== undefined && t(i18n)`type ${typeLabel(op.type, i18n)}`,
        op.format !== undefined && t(i18n)`format ${textFormatLabel(op.format, i18n)}`,
        op.description !== undefined &&
          (op.description
            ? t(i18n)`description ${quote(op.description)}`
            : t(i18n)`clear description`),
        ...Object.entries(FLAG_WORDS)
          .filter(([k]) => typeof (op as Record<string, unknown>)[k] === 'boolean')
          .map(([k, [yes, no]]) => ((op as Record<string, unknown>)[k] ? i18n._(yes) : i18n._(no))),
      ].filter(Boolean);
      return t(
        i18n,
      )`Change ${fld(op.object, op.field)}: ${parts.join(', ') || t(i18n)`no changes`}`;
    }
    case 'rename_field':
      return t(i18n)`Rename ${fld(op.object, op.field)} to ${op.name}`;
    case 'delete_field':
      return t(i18n)`Delete field ${fld(op.object, op.field)}`;
    case 'add_option':
      return t(
        i18n,
      )`Add option ${quote(op.option.label || op.option.value)} to ${fld(op.object, op.field)}`;
    case 'update_option':
      return t(
        i18n,
      )`Rename option ${op.value} of ${fld(op.object, op.field)} to ${quote(op.label)}`;
    case 'remove_option':
      return t(i18n)`Remove option ${op.value} from ${fld(op.object, op.field)}`;
    default:
      return String((op as { op?: unknown }).op ?? t(i18n)`Unknown change`).replaceAll('_', ' ');
  }
}

const DIFF_PROPERTY_WORDS: Record<string, MessageDescriptor> = {
  labelSingular: msg`singular label`,
  labelPlural: msg`plural label`,
  labelFieldId: msg`label field`,
  labelField: msg`label field`,
  label: msg`label`,
  description: msg`description`,
};
/**
 * One schema-engine diff operation (the `kind`-keyed form an extension preview
 * and a schema change's `operations` carry) in words. Unknown shapes fall back
 * to the operation kind.
 */
export function describeDiffOp(
  op: { kind: string; [key: string]: unknown },
  objects: ObjectView[],
  i18n: I18n = englishI18n(),
) {
  const s = (v: unknown) => String(v ?? '');
  const obj = (name: unknown) => objectByName({ objects }, s(name))?.labelSingular ?? s(name);
  const fld = (object: unknown, field: unknown) =>
    `${obj(object)} → ${objectByName({ objects }, s(object))?.fields.find((f) => f.name === s(field))?.label ?? s(field)}`;
  const quote = (v: unknown) => `“${s(v)}”`;
  const named = (v: unknown) => (v ?? {}) as Record<string, unknown>;
  switch (op.kind) {
    case 'create_object': {
      const o = named(op.object);
      return t(i18n)`Add object ${s(o.labelSingular || o.nameSingular)}`;
    }
    case 'update_object':
    case 'update_field': {
      const where = op.kind === 'update_object' ? obj(op.object) : fld(op.object, op.field);
      const flag = FLAG_WORDS[s(op.property)];
      if (flag) return t(i18n)`Change ${where}: ${i18n._(op.to ? flag[0] : flag[1])}`;
      const descriptor = DIFF_PROPERTY_WORDS[s(op.property)];
      const what = descriptor ? i18n._(descriptor) : s(op.property);
      if (op.property === 'calendar')
        return op.to
          ? t(i18n)`Configure calendar for ${where}`
          : t(i18n)`Clear calendar for ${where}`;
      if (op.property === 'summaryFields' && Array.isArray(op.to))
        return op.to.length
          ? t(i18n)`Change ${where}: record summary ${op.to.join(', ')}`
          : t(i18n)`Clear ${where} record summary`;
      if (op.property === 'labelFieldId') return t(i18n)`Change ${where}: ${what}`;
      if (op.property === 'labelField') return t(i18n)`Change ${where}: ${what} ${s(op.to)}`;
      if (op.property === 'format')
        return t(i18n)`Change ${where}: format ${textFormatLabel(op.to, i18n)}`;
      return t(
        i18n,
      )`Change ${where}: ${op.to ? `${what} ${quote(op.to)}` : t(i18n)`clear ${what}`}`;
    }
    case 'rename_object':
      return t(
        i18n,
      )`Rename object ${obj(named(op.from).nameSingular)} to ${s(named(op.to).nameSingular)} / ${s(named(op.to).namePlural)}`;
    case 'deprecate_object':
      return t(i18n)`Delete object ${obj(op.object)}`;
    case 'protect_object':
      return t(i18n)`Protect object ${obj(op.object)}`;
    case 'create_field': {
      const f = named(op.field);
      const type = typeLabel(s(f.type), i18n);
      return t(i18n)`Add field ${s(f.label || f.name)} (${type}) to ${obj(op.object)}`;
    }
    case 'rename_field':
      return t(i18n)`Rename ${fld(op.object, op.from)} to ${s(op.to)}`;
    case 'deprecate_field':
      return t(i18n)`Delete field ${fld(op.object, op.field)}`;
    case 'protect_field':
      return t(i18n)`Protect field ${fld(op.object, op.field)}`;
    case 'add_option': {
      const o = named(op.option);
      return t(i18n)`Add option ${quote(o.label || o.value)} to ${fld(op.object, op.field)}`;
    }
    case 'update_option':
      return t(
        i18n,
      )`Rename option ${s(op.value)} of ${fld(op.object, op.field)} to ${quote(op.to)}`;
    case 'remove_option':
      return t(i18n)`Remove option ${s(op.value)} from ${fld(op.object, op.field)}`;
    default:
      return s(op.kind || t(i18n)`Unknown change`).replaceAll('_', ' ');
  }
}

/** Whether a part of the schema is new, edited or deleted by a change. */
export type ChangeKind = 'added' | 'changed' | 'removed';
/** One property of an object or field, before and after; either side may be absent. */
export type ChangeDetail = { label: string; before?: string; after?: string; code?: boolean };
export type FieldChange = {
  /** The field's universal ID. */
  id: string;
  label: string;
  /** The field type in words, when known. */
  type?: string;
  kind: ChangeKind;
  details: ChangeDetail[];
};
/** Everything one schema change does to one object: its own properties, then its fields. */
export type ObjectChange = {
  /** The object's universal ID. */
  id: string;
  /** The object's API name, for its icon. */
  object: string;
  label: string;
  objectClass: 'entity' | 'event' | 'calendar';
  kind: ChangeKind;
  /** Set when the change gives the object a new singular label. */
  rename?: { from: string; to: string };
  details: ChangeDetail[];
  fields: FieldChange[];
};

const yesNo = (v: boolean, i18n: I18n) => (v ? t(i18n)`Yes` : t(i18n)`No`);

/**
 * A label with the identifier agents write, when they differ: "In progress
 * (in_progress)", "Name (legalName)".
 */
const named = (label: string | undefined, id: string) =>
  label && label !== id ? `${label} (${id})` : id;

/** A new field's flags in words: "Required · Unique · Searchable". */
function behavior(f: SchemaDiffField, i18n: I18n = englishI18n()) {
  return [
    f.isNullable ? t(i18n)`Optional` : t(i18n)`Required`,
    f.isUnique && t(i18n)`Unique`,
    f.isFilterable && t(i18n)`Filterable`,
    f.isSearchable && t(i18n)`Searchable`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * A schema change's diff grouped by the object it touches, and within an
 * object by field. The diff is the engine's own net result: objects and
 * fields are matched by universal ID, each property carries its value before
 * and after, and steps that cancel out are already gone. So "Name:
 * Engagement → Project" is exactly what approving does. The server also
 * gives each step the labels to show, found by universal ID, so nothing here
 * matches names against the workspace's schema.
 */
export function groupSchemaDiff(ops: SchemaDiffOperation[], i18n: I18n = englishI18n()) {
  const groups: ObjectChange[] = [];
  const byId = new Map<string, ObjectChange>();

  const group = (ref: DiffObjectRef) => {
    let g = byId.get(ref.objectId);
    if (!g) {
      g = {
        id: ref.objectId,
        object: ref.object,
        label: ref.objectLabel,
        objectClass: ref.objectClass,
        kind: 'changed',
        details: [],
        fields: [],
      };
      byId.set(ref.objectId, g);
      groups.push(g);
    }
    return g;
  };
  const entry = (op: DiffFieldRef) => {
    const g = group(op);
    let f = g.fields.find((x) => x.id === op.fieldId);
    if (!f) {
      f = { id: op.fieldId, label: op.fieldLabel, kind: 'changed', details: [] };
      if (op.fieldType) f.type = typeLabel(op.fieldType, i18n);
      g.fields.push(f);
    }
    return f;
  };
  /** What a new field's settings do: its options, what a relation links to, limits. */
  const settingDetails = (field: SchemaDiffField, targets: DiffTargetLabel[]): ChangeDetail[] => {
    const s = field.settings;
    const details: ChangeDetail[] = [];
    if (s.options?.length)
      details.push({
        label: t(i18n)`Options`,
        after: s.options.map((o) => named(o.label, o.value)).join(', '),
      });
    if (field.type === 'relation' && targets.length) {
      const many =
        s.relationCardinality === 'one_to_many' || s.relationCardinality === 'many_to_many';
      const names = joinOr(
        targets.map((t) => (many ? t.plural : t.singular)),
        i18n.locale,
      );
      details.push({
        label: t(i18n)`Links to`,
        after: many ? t(i18n)`Many ${{ targets: names }}` : t(i18n)`One ${{ targets: names }}`,
      });
    }
    if (s.onDelete)
      details.push({
        label: t(i18n)`If target is deleted`,
        after:
          s.onDelete === 'cascade' ? t(i18n)`Delete this record too` : t(i18n)`Clear this link`,
      });
    if (s.rollUpEvents) details.push({ label: t(i18n)`Rolls up events`, after: t(i18n)`Yes` });
    if (s.format) details.push({ label: t(i18n)`Format`, after: textFormatLabel(s.format, i18n) });
    if (field.type === 'member' && s.multiple)
      details.push({ label: t(i18n)`Allow several members`, after: t(i18n)`Yes` });
    if (s.maxValues) details.push({ label: t(i18n)`Most values`, after: String(s.maxValues) });
    return details;
  };
  const fieldName = (label: string | null, name: string | null) =>
    name ? named(label ?? undefined, name) : undefined;

  for (const op of ops) {
    switch (op.kind) {
      case 'create_object': {
        const o = op.object;
        const g = group({
          objectId: o.universalId,
          object: o.nameSingular,
          objectLabel: o.labelSingular,
          objectClass: o.class,
        });
        g.kind = 'added';
        g.details.push(
          { label: t(i18n)`Name`, after: o.labelSingular },
          { label: t(i18n)`Plural name`, after: o.labelPlural },
          { label: t(i18n)`API name`, after: `${o.nameSingular} / ${o.namePlural}`, code: true },
        );
        if (o.class === 'event')
          g.details.push({ label: t(i18n)`Kind`, after: t(i18n)`Event type` });
        if (o.description) g.details.push({ label: t(i18n)`Description`, after: o.description });
        if (o.summaryFields?.length)
          g.details.push({ label: t(i18n)`Record summary`, after: o.summaryFields.join(', ') });
        if (o.calendar)
          g.details.push({
            label: t(i18n)`Calendar`,
            after: calendarDescription(o.calendar, i18n),
          });
        if (o.labelField)
          g.details.push({
            label: t(i18n)`Label field`,
            after: fieldName(o.labelFieldLabel, o.labelField),
          });
        break;
      }
      case 'update_object': {
        const g = group(op);
        if (op.property === 'calendar') {
          g.details.push({
            label: t(i18n)`Calendar`,
            before: op.from ? calendarDescription(op.from, i18n) : undefined,
            after: op.to ? calendarDescription(op.to, i18n) : undefined,
          });
          break;
        }
        if (op.property === 'summaryFields') {
          g.details.push({
            label: t(i18n)`Record summary`,
            before: op.from.join(', ') || undefined,
            after: op.to.join(', ') || undefined,
          });
          break;
        }
        if (op.property === 'labelField') {
          g.details.push({
            label: t(i18n)`Label field`,
            before: fieldName(op.fromLabel, op.from),
            after: fieldName(op.toLabel, op.to),
          });
          break;
        }
        const label = {
          labelSingular: t(i18n)`Name`,
          labelPlural: t(i18n)`Plural name`,
          description: t(i18n)`Description`,
        }[op.property];
        g.details.push({ label, before: op.from || undefined, after: op.to || undefined });
        if (op.property === 'labelSingular' && op.from && op.to)
          g.rename = { from: op.from, to: op.to };
        break;
      }
      case 'rename_object':
        group(op).details.push({
          label: t(i18n)`API name`,
          before: `${op.from.nameSingular} / ${op.from.namePlural}`,
          after: `${op.to.nameSingular} / ${op.to.namePlural}`,
          code: true,
        });
        break;
      case 'deprecate_object':
        group(op).kind = 'removed';
        break;
      case 'protect_object':
        group(op).details.push({ label: t(i18n)`Protected`, after: t(i18n)`Yes` });
        break;
      case 'create_field': {
        const field = op.field;
        const f: FieldChange = {
          id: field.universalId,
          label: field.label,
          type: typeLabel(field.type, i18n),
          kind: 'added',
          details: [{ label: t(i18n)`API name`, after: field.name, code: true }],
        };
        if (field.description)
          f.details.push({ label: t(i18n)`Description`, after: field.description });
        f.details.push(
          { label: t(i18n)`Behavior`, after: behavior(field, i18n) },
          ...settingDetails(field, op.targetLabels ?? []),
        );
        group(op).fields.push(f);
        break;
      }
      case 'update_field': {
        const f = entry(op);
        const flag = FLAGS[op.property];
        if (op.property === 'format') {
          f.details.push({
            label: t(i18n)`Format`,
            before: textFormatLabel(op.from, i18n),
            after: textFormatLabel(op.to, i18n),
          });
        } else if (flag) {
          const word = (v: unknown) =>
            typeof v === 'boolean' ? yesNo(v !== !!flag.inverted, i18n) : undefined;
          f.details.push({ label: i18n._(flag.name), before: word(op.from), after: word(op.to) });
        } else
          f.details.push({
            label: op.property === 'label' ? t(i18n)`Label` : t(i18n)`Description`,
            before: typeof op.from === 'string' && op.from ? op.from : undefined,
            after: typeof op.to === 'string' && op.to ? op.to : undefined,
          });
        break;
      }
      case 'rename_field':
        entry(op).details.push({
          label: t(i18n)`API name`,
          before: op.from,
          after: op.to,
          code: true,
        });
        break;
      case 'deprecate_field':
        entry(op).kind = 'removed';
        break;
      case 'protect_field':
        entry(op).details.push({ label: t(i18n)`Protected`, after: t(i18n)`Yes` });
        break;
      case 'add_option':
        entry(op).details.push({
          label: t(i18n)`New option`,
          after: named(op.option.label, op.option.value),
        });
        break;
      case 'update_option':
        entry(op).details.push({
          label: t(i18n)`Option`,
          before: named(op.from, op.value),
          after: named(op.to, op.value),
        });
        break;
      case 'remove_option':
        entry(op).details.push({
          label: t(i18n)`Removed option`,
          before: named(op.optionLabel, op.value),
        });
        break;
      default: {
        // A newer server's step: keep it visible, in words.
        const unknown = op as { kind: string };
        group({
          objectId: `unknown:${unknown.kind}`,
          object: '',
          objectLabel: t(i18n)`Other`,
          objectClass: 'entity',
        }).details.push({ label: unknown.kind.replaceAll('_', ' ') });
      }
    }
  }
  // What the change is about comes first: new types, then types it changes
  // or deletes itself, then those where only fields change (such as the
  // other side of a new relation). Otherwise the engine's order stays.
  const rank = (g: ObjectChange) =>
    g.kind === 'added' ? 0 : g.kind === 'removed' || g.details.length ? 1 : 2;
  return groups.sort((a, b) => rank(a) - rank(b));
}

const lowerFirst = (s: string) => (s ? s[0]?.toLowerCase() + s.slice(1) : s);
/**
 * One line naming what a schema change does, from its grouped form: the
 * object-level moves first ("Rename Engagement to Project"), else each
 * field it touches ("Change Job title on Person"), two at most and a count.
 */
export function summarizeSchemaChange(groups: ObjectChange[], i18n: I18n = englishI18n()) {
  const phrases = groups.flatMap((g) => {
    if (g.kind === 'added') return [t(i18n)`Add the ${g.label} type`];
    if (g.kind === 'removed') return [t(i18n)`Delete the ${g.label} type`];
    return g.rename ? [t(i18n)`Rename ${g.rename.from} to ${g.rename.to}`] : [];
  });
  if (!phrases.length)
    for (const g of groups) {
      for (const f of g.fields)
        phrases.push(
          f.kind === 'added'
            ? t(i18n)`Add ${f.label} to ${g.label}`
            : f.kind === 'removed'
              ? t(i18n)`Delete ${f.label} from ${g.label}`
              : t(i18n)`Change ${f.label} on ${g.label}`,
        );
      if (!g.fields.length) phrases.push(t(i18n)`Change ${g.label}`);
    }
  const shown = phrases.slice(0, 2).map((p, i) => (i && i18n.locale === 'en' ? lowerFirst(p) : p));
  const rest = phrases.length - shown.length;
  return rest > 0
    ? t(i18n)`${shown.join(', ')} and ${rest} more`
    : joinWords(shown, 'and', i18n.locale);
}
