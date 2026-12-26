import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { BuiltInView, EventColumn, FieldView, ObjectView } from '@retainer/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  ArrowUpRight,
  Brain,
  ChevronRight,
  KeyRound,
  Lightbulb,
  Lock,
  type LucideIcon,
  MessageSquare,
  ShieldCheck,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { objectColor } from '../../ui/colors.js';
import {
  Badge,
  Button,
  CardGrid,
  Check,
  Code,
  DescriptionLine,
  Empty,
  EntityHeader,
  Input,
  Muted,
  NavItem,
  NavList,
  Notice,
  objectIcon,
  Panel,
  Property,
  PropertyList,
  Row,
  Section,
  SheetPresence,
  SplitView,
  Stack,
  Table,
  Td,
  TextButton,
  Tooltip,
  Tr,
} from '../../ui/index.js';
import { NativeSelect } from '../../ui/native-select.js';
import { recordWriteFailure } from '../records/words.js';
import { objectByName, QueryError, sortObjects, useView } from '../state.js';
import { AgentPathProperties, objectPaths, useAgentDescription, useAgentView } from '../view.js';
import { CalendarSettings } from './calendar-settings.js';
import { FieldSheet, FLAGS } from './field-sheet.js';
import { CORE_ROLE_TEXT, FieldTypeLabel, OwnerBadge } from './schema-labels.js';
import { matchesField, typeDetail } from './schema-model.js';

/** The built-in columns every event record has beside its fields. */
const EVENT_COLUMN_INFO: Record<
  EventColumn,
  { label: ReturnType<typeof msg>; description: ReturnType<typeof msg> }
> = {
  occurredAt: { label: msg`Occurred at`, description: msg`When it happened` },
  channel: {
    label: msg`Source`,
    description: msg`The source system or account, e.g. gmail or zoom; part of its identity`,
  },
  externalId: {
    label: msg`External ID`,
    description: msg`Its ID in that channel; logging it again adds to the same event`,
  },
};

const BUILT_IN_ICONS: Record<BuiltInView['name'], LucideIcon> = {
  fact: Lightbulb,
  comment: MessageSquare,
  memory: Brain,
};

export function ObjectsTab() {
  const { t, i18n } = useLingui();
  const { session, schema } = useWorkspace(),
    { search, setSearch } = useView();
  const [introOpen, setIntroOpen] = useState(
    () => window.matchMedia?.('(min-width: 48rem)').matches ?? true,
  );
  const objects = sortObjects(schema.objects);
  const { builtIns } = schema;
  const named = builtIns.find((b) => b.name === search.object);
  const object = named ? undefined : (objectByName({ objects }, search.object) ?? objects[0]);
  // With no objects yet, the built-ins are still there to look at.
  const builtIn = named ?? (object ? undefined : builtIns[0]);
  const field = object?.fields.find((f) => f.name === search.field);
  const opened = useMemo(() => (object && field ? { object, field } : undefined), [object, field]);
  const offerTemplates = objects.every((object) => object.class === 'calendar');
  const select = (object: string, field?: string) => void setSearch({ object, field });
  const entities = objects.filter((o) => o.class !== 'event'),
    eventTypes = objects.filter((o) => o.class === 'event');
  const navItem = (o: ObjectView) => (
    <NavItem
      key={o.nameSingular}
      icon={objectIcon(o.nameSingular, o.class)}
      color={objectColor(o.nameSingular)}
      label={o.labelPlural}
      meta={o.fields.length}
      active={o.nameSingular === object?.nameSingular}
      onSelect={() => select(o.nameSingular)}
    />
  );
  return (
    <>
      {offerTemplates ? <TemplatePicker /> : null}
      <details open={introOpen} onToggle={(event) => setIntroOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer rounded-sm py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11">
          <Trans>How records and activity work</Trans>
        </summary>
        <div className="mt-2 flex flex-col gap-6">
          <ClassIntro />
        </div>
      </details>
      {objects.length ? null : (
        <Empty
          title={t`No objects yet`}
          description={
            canMutate(session, 'schema:write')
              ? t`Apply a template above, or let an agent propose objects.`
              : t`A workspace admin can add the first ones.`
          }
        />
      )}
      {object || builtIn ? (
        <SplitView
          nav={
            <>
              {/* Grouped native options keep all objects reachable on touch screens. */}
              <label className="flex min-w-0 flex-col gap-1.5 text-sm font-medium md:hidden">
                <Trans>Schema object</Trans>
                <NativeSelect
                  controlSize="large"
                  value={object?.nameSingular ?? builtIn?.name}
                  onChange={(event) => select(event.currentTarget.value)}
                >
                  {[
                    { label: t`Records`, items: entities },
                    { label: t`Events`, items: eventTypes },
                    { label: t`Built-in`, items: builtIns },
                  ].map(({ label, items }) =>
                    items.length ? (
                      <optgroup key={label} label={label}>
                        {items.map((item) => {
                          const name = 'nameSingular' in item ? item.nameSingular : item.name;
                          return (
                            <option key={name} value={name}>
                              {item.labelPlural}
                            </option>
                          );
                        })}
                      </optgroup>
                    ) : null,
                  )}
                </NativeSelect>
              </label>
              <div className="hidden md:block">
                {entities.length ? (
                  <NavList label={t`Records`}>{entities.map(navItem)}</NavList>
                ) : null}
                {eventTypes.length ? (
                  <NavList label={t`Events`}>{eventTypes.map(navItem)}</NavList>
                ) : null}
                {builtIns.length ? (
                  <NavList label={t`Built-in`}>
                    {builtIns.map((b) => (
                      <NavItem
                        key={b.name}
                        icon={BUILT_IN_ICONS[b.name]}
                        label={b.labelPlural}
                        meta={b.fields.length}
                        active={b.name === builtIn?.name}
                        onSelect={() => select(b.name)}
                      />
                    ))}
                  </NavList>
                ) : null}
              </div>
            </>
          }
        >
          {builtIn ? (
            <BuiltInDetail builtIn={builtIn} />
          ) : object ? (
            <ObjectDetail
              key={object.nameSingular}
              object={object}
              selectedField={field?.name}
              onOpenField={(name) => select(object.nameSingular, name)}
            />
          ) : null}
        </SplitView>
      ) : null}
      <SheetPresence item={opened}>
        {(item) => (
          <FieldSheet
            {...item}
            onClose={() => void setSearch({ field: undefined })}
            onNavigate={select}
          />
        )}
      </SheetPresence>
    </>
  );
}

/**
 * What the two classes are and how each is written, above the object list
 * (5.8): a record is kept up to date; an event happened once.
 */
function ClassIntro() {
  const agentView = useAgentView();
  return (
    <div className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold">
          <Trans>Records</Trans>
        </h2>
        <Muted>
          <Trans>
            Things you track, like people, companies and deals. Every value keeps who wrote it and
            why.
          </Trans>{' '}
          {agentView ? (
            <Trans>
              Agents write them with <Code>upsert_record</Code> (
              <Code>POST /v1/objects/:object/upsert</Code>). People edit them here.
            </Trans>
          ) : (
            <Trans>Agents and people keep them up to date.</Trans>
          )}
        </Muted>
      </div>
      <div className="space-y-1">
        <h2 className="text-sm font-semibold">
          <Trans>Events</Trans>
        </h2>
        <Muted>
          <Trans>
            What happened, like conversations and notes. They show where values and facts came from.
          </Trans>{' '}
          {agentView ? (
            <Trans>
              Agents and integrations log them with <Code>log_event</Code> (
              <Code>POST /v1/events</Code>). The same source and ID adds to the same event.
            </Trans>
          ) : (
            <Trans>Agents and integrations add them.</Trans>
          )}
        </Muted>
      </div>
    </div>
  );
}

/**
 * Facts: part of every workspace and fixed by Retainer, so there is nothing
 * to change here; agents write them through their own tools.
 */
function BuiltInDetail({ builtIn }: { builtIn: BuiltInView }) {
  const { t } = useLingui();
  const agentView = useAgentView();
  return (
    <>
      <EntityHeader
        icon={BUILT_IN_ICONS[builtIn.name]}
        title={builtIn.labelPlural}
        meta={
          <>
            {agentView ? <Code>{builtIn.name}</Code> : null}
            <Badge>
              <Trans>Built in</Trans>
            </Badge>
          </>
        }
        description={builtIn.description}
      />
      <div className="@container">
        <ul
          aria-label={t`${builtIn.labelPlural} fields`}
          className="divide-y divide-border rounded-lg border border-border @min-[36rem]:hidden"
        >
          {builtIn.fields.map((field) => (
            <li key={field.name} className="space-y-1 px-3 py-3 text-sm">
              <Row>
                <Code>{field.name}</Code>
                <Muted>{field.type}</Muted>
              </Row>
              <p className="text-muted-foreground [overflow-wrap:anywhere]">{field.description}</p>
            </li>
          ))}
        </ul>
        <div className="hidden @min-[36rem]:block">
          <Table
            label={t`${builtIn.labelPlural} fields`}
            headers={[{ label: t`Field` }, { label: t`Type` }, { label: t`Description` }]}
          >
            {builtIn.fields.map((f) => (
              <Tr key={f.name}>
                <Td first>
                  <Code>{f.name}</Code>
                </Td>
                <Td>{f.type}</Td>
                <Td>
                  <Muted>{f.description}</Muted>
                </Td>
              </Tr>
            ))}
          </Table>
        </div>
      </div>
      {agentView ? (
        <Section title={t`How agents use it`}>
          <PropertyList>
            <Property label={t`Written with`}>
              <Row>
                {builtIn.writeWith.map((tool) => (
                  <Code key={tool}>{tool}</Code>
                ))}
              </Row>
            </Property>
            <Property label={t`Read with`}>
              <Row>
                {builtIn.readWith.map((tool) => (
                  <Code key={tool}>{tool}</Code>
                ))}
              </Row>
            </Property>
          </PropertyList>
        </Section>
      ) : null}
    </>
  );
}

/** Keyed by object, so the field filter starts empty for each one. */
function ObjectDetail({
  object,
  selectedField,
  onOpenField,
}: {
  object: ObjectView;
  selectedField?: string;
  onOpenField: (name: string) => void;
}) {
  const { t, i18n } = useLingui();
  const agentView = useAgentView(),
    agentDescription = useAgentDescription();
  const { schema } = useWorkspace();
  const [query, setQuery] = useState('');
  const label = object.fields.find((f) => f.name === object.labelField);
  const shown = object.fields.filter((f) => matchesField(f, query, i18n));
  return (
    <>
      <EntityHeader
        icon={objectIcon(object.nameSingular, object.class)}
        color={objectColor(object.nameSingular)}
        title={object.labelPlural}
        meta={
          <>
            {agentView ? (
              <>
                <Code>{object.nameSingular}</Code>
                <Code>{object.namePlural}</Code>
              </>
            ) : null}
            {object.class === 'event' ? (
              <Badge>
                <Trans>Event</Trans>
              </Badge>
            ) : null}
            <OwnerBadge owner={object.owner} />
            {label ? (
              <span>
                <Trans>Records named by {label.label}</Trans>
              </span>
            ) : null}
            {object.summaryFields?.length ? (
              <span>
                <Trans>
                  Record summary ·{' '}
                  {object.summaryFields
                    .map((name) => object.fields.find((f) => f.name === name)?.label ?? name)
                    .join(' · ')}
                </Trans>
              </span>
            ) : null}
          </>
        }
        description={object.description}
        actions={
          <Button size="small" variant="ghost" className="pointer-coarse:min-h-11" asChild>
            <Link to="/o/$object" params={{ object: object.nameSingular }}>
              <Trans>Browse records</Trans>
              <ArrowUpRight size={14} aria-hidden />
            </Link>
          </Button>
        }
      />
      {agentView ? (
        <Section title={t`How agents use it`}>
          <PropertyList>
            <AgentPathProperties {...objectPaths(object)} />
          </PropertyList>
        </Section>
      ) : null}
      <CalendarSettings key={JSON.stringify(object.calendar)} object={object} />
      <Row>
        <div className="min-w-0 flex-1 sm:max-w-xs pointer-coarse:[&>input]:min-h-11 pointer-coarse:[&>input]:text-base">
          <Input
            type="search"
            aria-label={t`Filter fields`}
            placeholder={t`Filter fields…`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <Muted>
          {query ? t`${shown.length} of ${object.fields.length}` : object.fields.length}{' '}
          {object.fields.length === 1 ? t`field` : t`fields`}
        </Muted>
      </Row>
      {shown.length ? (
        <div className="@container">
          <ul
            aria-label={t`${object.labelPlural} fields`}
            className="divide-y divide-border rounded-lg border border-border @min-[42rem]:hidden"
          >
            {shown.map((field) => (
              <CompactField
                key={field.name}
                field={field}
                detail={typeDetail(field, schema.objects, i18n)}
                isLabel={field.name === object.labelField}
                objectOwner={object.owner}
                onOpen={() => onOpenField(field.name)}
              />
            ))}
          </ul>
          <div className="hidden @min-[42rem]:block">
            <Table
              label={t`${object.labelPlural} fields`}
              headers={[
                { label: t`Field` },
                { label: t`Type` },
                ...FLAGS.map((f) => ({ label: i18n._(f.label), align: 'center' as const })),
              ]}
            >
              {shown.map((f) => {
                const detail = typeDetail(f, schema.objects, i18n);
                return (
                  <Tr
                    key={f.name}
                    data-schema-field={f.name}
                    selected={f.name === selectedField}
                    onOpen={() => onOpenField(f.name)}
                  >
                    <Td first>
                      <Row>
                        <TextButton
                          className="pointer-coarse:min-h-11"
                          onClick={() => onOpenField(f.name)}
                        >
                          {f.label}
                        </TextButton>
                        {f.name === object.labelField ? (
                          <Tooltip
                            content={t`Names this object’s records wherever they are referenced.`}
                          >
                            <KeyRound size={13} aria-label={t`Label field`} />
                          </Tooltip>
                        ) : null}
                        {f.readOnly ? (
                          <Tooltip content={t`Read only: filled in by Retainer.`}>
                            <Lock size={13} aria-label={t`Read only`} />
                          </Tooltip>
                        ) : null}
                        {f.coreRole || f.isProtected ? (
                          <Tooltip
                            content={
                              f.coreRole
                                ? i18n._(CORE_ROLE_TEXT[f.coreRole])
                                : t`Protected: Retainer depends on it. It can be renamed but not deleted.`
                            }
                          >
                            <ShieldCheck
                              size={13}
                              aria-label={f.coreRole ? t`Core field` : t`Protected`}
                            />
                          </Tooltip>
                        ) : null}
                        {f.owner !== object.owner ? <OwnerBadge owner={f.owner} /> : null}
                      </Row>
                      {agentView ? <Code>{f.name}</Code> : null}
                      <DescriptionLine>{agentDescription(f.description)}</DescriptionLine>
                    </Td>
                    <Td>
                      <FieldTypeLabel field={f} />
                      {detail ? (
                        <div>
                          <Muted>{detail}</Muted>
                        </div>
                      ) : null}
                    </Td>
                    {FLAGS.map((flag) => (
                      <Td key={flag.label.id} align="center">
                        <Check value={flag.on(f)} />
                      </Td>
                    ))}
                  </Tr>
                );
              })}
            </Table>
          </div>
        </div>
      ) : (
        <Empty title={query ? t`No matching fields` : t`No fields yet`} />
      )}
      {object.class === 'event' ? (
        <Section
          title={t`Event columns`}
          hint={
            agentView
              ? t`Every event has these. Agents fill them with log_event.`
              : t`Every event has these.`
          }
        >
          <PropertyList>
            {(object.eventColumns ?? []).map((c) => (
              <Property key={c} label={i18n._(EVENT_COLUMN_INFO[c].label)}>
                <Row>
                  {agentView ? <Code>{c}</Code> : null}
                  <Muted>{i18n._(EVENT_COLUMN_INFO[c].description)}</Muted>
                </Row>
              </Property>
            ))}
          </PropertyList>
        </Section>
      ) : null}
    </>
  );
}

function CompactField({
  field,
  detail,
  isLabel,
  objectOwner,
  onOpen,
}: {
  field: FieldView;
  detail: string | null;
  isLabel: boolean;
  /** A field says who owns it only when that differs from its object. */
  objectOwner: ObjectView['owner'];
  onOpen: () => void;
}) {
  const { i18n } = useLingui();
  const agentView = useAgentView(),
    agentDescription = useAgentDescription();
  return (
    <li data-schema-field={field.name}>
      <button
        type="button"
        onClick={onOpen}
        className="flex min-h-11 w-full items-center gap-3 px-3 py-3 text-start text-sm hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-1 [overflow-wrap:anywhere]">
          <span className="font-medium">{field.label}</span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {agentView ? <Code>{field.name}</Code> : null}
            <FieldTypeLabel field={field} />
            {detail ? <span className="min-w-0">{detail}</span> : null}
          </span>
          <DescriptionLine>{agentDescription(field.description)}</DescriptionLine>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {isLabel ? (
              <Badge tone="quiet">
                <Trans>Label field</Trans>
              </Badge>
            ) : null}
            {FLAGS.filter((flag) => flag.on(field)).map((flag) => (
              <Badge tone="quiet" key={flag.label.id}>
                {i18n._(flag.label)}
              </Badge>
            ))}
            {field.readOnly ? (
              <Badge tone="quiet">
                <Trans>Read only</Trans>
              </Badge>
            ) : null}
            {field.owner !== objectOwner ? <OwnerBadge owner={field.owner} /> : null}
          </span>
        </span>
        <ChevronRight size={16} aria-hidden className="shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
}

function TemplatePicker() {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace(),
    client = useQueryClient();
  const templates = useQuery({
    queryKey: [session.workspace.id, 'templates'],
    queryFn: ({ signal }) => api.templates(signal),
  });
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [proposed, setProposed] = useState(false);
  const allowed = canMutate(session, 'schema:write');
  async function apply(name: string) {
    setBusy(true);
    setError('');
    try {
      const result = await api.applyTemplate(name);
      setProposed(result.status === 'proposed');
      await client.invalidateQueries({ queryKey: [session.workspace.id] });
    } catch (e) {
      setError(i18n._(recordWriteFailure(e, msg`Couldn’t confirm that worked. Reload to check.`)));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section title={t`Start from a template`} hint={t`Adds ready-made objects and fields.`}>
      {proposed ? (
        <Notice>
          <Trans>Review the proposed template in the review inbox.</Trans>
        </Notice>
      ) : null}
      {error ? <Notice error>{error}</Notice> : null}
      {templates.error ? (
        <QueryError error={templates.error} title={t`Couldn’t load templates`} />
      ) : null}
      <CardGrid>
        {templates.data?.templates.map((t) => (
          <Panel key={t.name} title={t.label}>
            <Stack>
              <Muted>{t.description}</Muted>
              {allowed ? (
                <Row>
                  <Button variant="primary" disabled={busy} onClick={() => void apply(t.name)}>
                    <Trans>Apply {t.label}</Trans>
                  </Button>
                </Row>
              ) : null}
            </Stack>
          </Panel>
        ))}
      </CardGrid>
    </Section>
  );
}
