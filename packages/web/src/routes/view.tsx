import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import type { ObjectView, PresentedRecord } from '@retainer/shared';
import { useCallback, useContext } from 'react';
import { cn } from '../ui/core.js';
import { ApiName, Code, CopyButton, Property, PropertyList, Row, Section } from '../ui/index.js';
import {
  asViewLevel,
  isAgentView,
  isSimple,
  VIEW_LEVELS,
  ViewContext,
  type ViewLevel,
} from '../ui/view-level.js';

/**
 * The View control: Simple, Standard or Agent. Agent shows how agents address,
 * read and write what is on the page, and what Retainer tells them. Each level
 * only adds to the one before. Remembered per workspace and actor in this browser. It changes what is
 * displayed, never what is sent.
 */
export const VIEW_LEVEL_KEY = 'retainer:view-level:v2';
export const viewLevelKey = (scope: string) => `${VIEW_LEVEL_KEY}:${scope}`;
export const viewHintKey = (scope: string) => `retainer:view-hint:v1:${scope}`;
export { VIEW_LEVELS, ViewContext, type ViewLevel };

/** The scoped level in this browser; Simple by default, including after upgrade. */
export function readViewLevel(storage: () => Pick<Storage, 'getItem'>, scope: string): ViewLevel {
  try {
    const stored = storage().getItem(viewLevelKey(scope));
    return asViewLevel(stored) ?? 'simple';
  } catch {
    return 'simple';
  }
}

/** Remembers the level; false when the browser refuses storage (it still works for the visit). */
export function writeViewLevel(
  storage: () => Pick<Storage, 'setItem'>,
  scope: string,
  level: ViewLevel,
): boolean {
  try {
    storage().setItem(viewLevelKey(scope), level);
    return true;
  } catch {
    return false;
  }
}

/** Whether the daily-work presentation is active. */
export const useSimple = () => isSimple(useContext(ViewContext).level);
/** Whether Agent view is on. */
export const useAgentView = () => isAgentView(useContext(ViewContext).level);
/** `name` while Agent view is on, for an `apiName` prop; otherwise nothing. */
export function useApiName() {
  const on = useAgentView();
  // Stable while the switch holds, so memoized columns and options keep it as a dependency.
  return useCallback((name: string | undefined) => (on ? name : undefined), [on]);
}
/**
 * A field or object description in agent view, for a `descriptionLine` prop
 * (agent view spec §4); otherwise nothing. A blank description shows nothing.
 */
export function useAgentDescription() {
  const on = useAgentView();
  return useCallback(
    (description: string | null | undefined) =>
      on && description?.trim() ? description.trim() : undefined,
    [on],
  );
}

type AgentPath = { tools: string[]; routes: string[] };

type AgentPaths = {
  read: AgentPath;
  /** Creates it; only for events, which are logged once and then corrected. */
  log?: AgentPath;
  correct?: AgentPath;
  /** Absent when nothing writes it, such as an entry a connected calendar manages. */
  write?: AgentPath;
};

/** How agents read and write one existing record: MCP tools and REST routes. */
export function recordPaths(
  object: Pick<ObjectView, 'class' | 'nameSingular'>,
  record: Pick<PresentedRecord, 'id' | 'event' | 'calendar'>,
): AgentPaths {
  const { id } = record;
  if (object.class === 'event')
    return {
      read: {
        tools: ['get_record', 'get_event_content'],
        routes: [`GET /v1/events/${id}`, `GET /v1/events/${id}/content`],
      },
      log: { tools: ['log_event'], routes: ['POST /v1/events'] },
      // A synced event is read only, except for corrections to its title and summary.
      correct: record.event?.source
        ? { tools: ['correct_synced_event'], routes: [`POST /v1/events/${id}/correction`] }
        : { tools: ['upsert_record'], routes: [`PATCH /v1/records/${id}`] },
    };
  return {
    read: {
      tools: ['get_context', 'get_record', 'get_timeline'],
      routes: [`GET /v1/records/${id}`],
    },
    ...(record.calendar?.managed
      ? {}
      : {
          write: {
            tools: ['upsert_record'],
            routes: [`POST /v1/objects/${object.nameSingular}/upsert`, `PATCH /v1/records/${id}`],
          },
        }),
  };
}

/** How agents read and write an object's records as a set. */
export function objectPaths(object: Pick<ObjectView, 'class' | 'nameSingular'>): {
  read: AgentPath;
  write: AgentPath;
} {
  return {
    read: {
      tools: ['query_records', 'aggregate_records'],
      routes: [`POST /v1/objects/${object.nameSingular}/query`],
    },
    write:
      object.class === 'event'
        ? { tools: ['log_event'], routes: ['POST /v1/events'] }
        : {
            tools: ['upsert_record', 'upsert_records'],
            routes: [`POST /v1/objects/${object.nameSingular}/upsert`],
          },
  };
}

/** An API name beside a label, only in Agent view. */
export function ApiLabel({ name }: { name: string }) {
  return useAgentView() ? <ApiName>{name}</ApiName> : null;
}

function Codes({ path }: { path: AgentPath }) {
  return (
    <Row>
      {[...path.tools, ...path.routes].map((name) => (
        <Code key={name}>{name}</Code>
      ))}
    </Row>
  );
}

/** The rows of a property list that say how agents read and write something. */
export function AgentPathProperties({ read, log, correct, write }: AgentPaths) {
  const { i18n } = useLingui();
  const rows: [string, AgentPath | undefined][] = [
    [i18n._(msg`Read with`), read],
    [i18n._(msg`Logged with`), log],
    [i18n._(msg`Corrected with`), correct],
    [i18n._(msg`Written with`), write],
  ];
  return rows.map(([label, path]) =>
    path ? (
      <Property key={label} label={label}>
        <Codes path={path} />
      </Property>
    ) : null,
  );
}

/**
 * How an agent addresses a record: its object's API name and class, its ID
 * with a copy button, and how it is read and written. Agent view only.
 */
export function AgentFacts({
  record,
  object,
}: {
  record: Pick<PresentedRecord, 'id' | 'object' | 'event' | 'calendar'>;
  object: ObjectView | undefined;
}) {
  const { i18n } = useLingui();
  if (!useAgentView()) return null;
  return (
    <Section title={i18n._(msg`For agents`)}>
      <PropertyList>
        <Property label={i18n._(msg`Object`)}>
          <Row>
            <Code>{record.object}</Code>
            <Code>{object?.class ?? i18n._(msg`Unknown`)}</Code>
          </Row>
        </Property>
        <Property label={i18n._(msg`ID`)}>
          <Row nowrap>
            <Code>{record.id}</Code>
            <CopyButton value={record.id} label={i18n._(msg`Copy ID`)} />
          </Row>
        </Property>
        {object ? <AgentPathProperties {...recordPaths(object, record)} /> : null}
      </PropertyList>
    </Section>
  );
}

/**
 * The same in one wrapping line, for a page that is not a record: its ID, when
 * it has one, and the tools that read and write it. Agent view only.
 */
export function AgentLine({
  id,
  read,
  write,
  className,
}: {
  id?: string | undefined;
  read: string[];
  write: string[];
  className?: string;
}) {
  const { i18n } = useLingui();
  if (!useAgentView()) return null;
  const tools = (names: string[]) => names.map((name) => <Code key={name}>{name}</Code>);
  return (
    <section
      aria-label={i18n._(msg`For agents`)}
      className={cn(
        'flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground',
        className,
      )}
    >
      {id ? (
        <span className="flex min-w-0 items-center gap-1.5">
          {i18n._(msg`ID`)} <Code>{id}</Code>
          <CopyButton value={id} label={i18n._(msg`Copy ID`)} iconOnly />
        </span>
      ) : null}
      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
        {i18n._(msg`Read with`)} {tools(read)}
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
        {i18n._(msg`Written with`)} {tools(write)}
      </span>
    </section>
  );
}
