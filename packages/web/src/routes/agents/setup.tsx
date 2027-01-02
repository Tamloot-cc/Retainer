import { Trans, useLingui } from '@lingui/react/macro';
import type {
  AgentChannel,
  AgentDefinition,
  AgentDetail,
  AgentTriggerStatus,
  AgentVersionSummary,
} from '@retainer/shared';
import { useMutation } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { api } from '../../api/client.js';
import { useTimeZone } from '../../api/time-zone.js';
import { useMemberNames } from '../../fields/member/member.js';
import { formatFor, isolate } from '../../locales/format.js';
import { Badge, Button, CodeBlock, Empty, Loading, Notice, WithHint } from '../../ui/index.js';
import { type SectionGroup, SectionList } from '../../ui/section-list.js';
import { channelIcons, channelNames } from '../automations/channel.js';
import { OperationFailure } from '../automations/failure.js';
import { Clamped, Fact, Group } from '../jobs/how.js';
import { stopsWhenText, whenText } from '../jobs/plain.js';
import { QueryError, ReadMore } from '../state.js';
import { useAgentView } from '../view.js';
import { PagesError } from './parts.js';
import {
  type AgentSection,
  useAgentChannels,
  useAgentPages,
  useAgentWords,
  useRefreshAgents,
  useRunningVersion,
} from './state.js';
import {
  agentTriggerText,
  blockedTriggerText,
  channelDoes,
  daysText,
  firstSentence,
  toolKind,
  toolLabels,
} from './words.js';

/** What the agent's definition says, one part at a time. None of it is generated text. */
export function AgentSetup({
  agent,
  section,
  onSection,
}: {
  agent: AgentDetail;
  section: AgentSection | undefined;
  onSection: (section: AgentSection | undefined) => void;
}) {
  const { t, i18n } = useLingui();
  const { definition } = agent;
  const { query, loaded } = useAgentWords();
  const channels = useAgentChannels(agent);
  const groups: SectionGroup<AgentSection>[] = [
    ...(definition
      ? [
          {
            title: t({ message: 'What it does', context: 'An agent' }),
            items: [
              { value: 'instructions' as const, label: t`Instructions` },
              { value: 'starts' as const, label: t`Starts and ends` },
              { value: 'can' as const, label: t`What the agent can do` },
              { value: 'limits' as const, label: t`Limits` },
            ],
          },
        ]
      : []),
    ...(definition && channels.length
      ? [
          {
            title: t`Channels`,
            items: channels.map(({ kind }) => ({
              value: kind,
              label: i18n._(channelNames[kind]),
              icon: channelIcons[kind],
            })),
          },
        ]
      : []),
    { title: t`History`, items: [{ value: 'versions', label: t`Earlier versions` }] },
  ];
  return (
    <section aria-label={t`Setup`} className="flex min-w-0 flex-col gap-6 text-sm">
      {agent.pendingVersion ? <PendingVersion agent={agent} /> : null}
      <SectionList label={t`Setup`} groups={groups} value={section} onChange={onSection}>
        {(current) =>
          !definition || current === 'versions' ? (
            <Versions agent={agent} />
          ) : current === 'instructions' ? (
            <Instructions definition={definition} />
          ) : current === 'limits' ? (
            <Limits definition={definition} />
          ) : !loaded ? (
            // The rest names records, tools and numbers, which are read apart.
            query.error ? (
              <QueryError
                error={query.error}
                title={t`Couldn’t load the setup`}
                retry={() => void query.refetch()}
                retrying={query.isFetching}
              />
            ) : (
              <Loading>
                <Trans>Loading…</Trans>
              </Loading>
            )
          ) : current === 'starts' ? (
            <Starts agent={agent} definition={definition} />
          ) : current === 'can' ? (
            <Can agent={agent} definition={definition} />
          ) : (
            <Channel
              kind={current}
              address={channels.find(({ kind }) => kind === current)?.address ?? null}
              definition={definition}
            />
          )
        }
      </SectionList>
    </section>
  );
}

function Part({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex max-w-[860px] flex-col gap-6">
      <WithHint label={title} hint={hint}>
        <h2 className="text-base font-semibold">{title}</h2>
      </WithHint>
      {children}
    </section>
  );
}

function Instructions({ definition }: { definition: AgentDefinition }) {
  const { t } = useLingui();
  const agentView = useAgentView();
  return (
    <Part title={t`Instructions`}>
      <p dir="auto" className="w-fit max-w-full whitespace-pre-wrap wrap-anywhere">
        {definition.instructions}
      </p>
      {agentView && definition.code ? <CodeBlock code={definition.code} summary={t`Code`} /> : null}
    </Part>
  );
}

/** What starts it, by who or what does, and what ends it. */
function Starts({ agent, definition }: { agent: AgentDetail; definition: AgentDefinition }) {
  const { t, i18n } = useLingui();
  const { objects } = useAgentWords();
  const button = definition.recordAction;
  const buttonOn = button && objects.get(button.objectTypeId)?.view.labelPlural;
  const stop = definition.stop && stopsWhenText({ stopWhen: definition.stop }, objects, i18n);
  const of = (...kinds: AgentTriggerStatus['on']['kind'][]) =>
    agent.triggers.filter(({ on }) => kinds.includes(on.kind));
  const groups = [
    { label: t`When someone gets in touch`, triggers: of('email', 'whatsapp', 'phone') },
    { label: t`When a record is added or changes`, triggers: of('record_change') },
    { label: t`On a schedule`, triggers: of('schedule') },
  ].filter(({ triggers }) => triggers.length);
  return (
    <Part title={t`Starts and ends`}>
      <Group title={t`Starts`}>
        {groups.map(({ label, triggers }) => (
          <Fact key={label} label={label}>
            <ul className="flex flex-col gap-3">
              {triggers.map((trigger) => (
                <Trigger key={trigger.name} trigger={trigger} running={agent.state === 'on'} />
              ))}
            </ul>
          </Fact>
        ))}
        {button ? (
          <Fact label={t({ message: 'When someone starts it', context: 'An agent' })}>
            <p className="font-medium text-foreground wrap-anywhere">
              {t`Someone presses “${isolate(button.label)}”`}
            </p>
            {buttonOn ? (
              <p className="wrap-anywhere">{t`The button is on: ${isolate(buttonOn)}`}</p>
            ) : null}
            <p dir="auto" className="w-fit max-w-full wrap-anywhere">
              {button.goal}
            </p>
          </Fact>
        ) : groups.length ? null : (
          <Fact label={t({ message: 'When someone starts it', context: 'An agent' })}>
            <Trans>Someone gives it a task</Trans>
          </Fact>
        )}
      </Group>
      <Group title={t`Ends`}>
        <Fact label={t`When its work is done`}>
          <Trans>The agent decides, or someone stops it.</Trans>
        </Fact>
        {stop ? <Fact label={t`Stops when`}>{stop}</Fact> : null}
        <Fact label={t`At the latest`}>{t`After ${daysText(definition.limits.days, i18n)}`}</Fact>
      </Group>
    </Part>
  );
}

function Trigger({ trigger, running }: { trigger: AgentTriggerStatus; running: boolean }) {
  const { t, i18n } = useLingui();
  const agentView = useAgentView();
  const { objects } = useAgentWords();
  const { data: timeZone } = useTimeZone();
  const { title, text } = agentTriggerText(trigger, objects, i18n);
  return (
    <li>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium text-foreground wrap-anywhere">
        <bdi>{title}</bdi>
        {trigger.state === 'blocked' ? <Badge tone="error">{t`Blocked`}</Badge> : null}
      </p>
      {text ? <p className="wrap-anywhere">{text}</p> : null}
      {'start' in trigger.do ? (
        <p dir="auto" className="w-fit max-w-full wrap-anywhere">
          {trigger.do.start.goal}
        </p>
      ) : null}
      {trigger.state === 'blocked' ? (
        <p className="text-foreground">{blockedTriggerText(trigger.blocked?.code, i18n)}</p>
      ) : null}
      {trigger.nextAt && running ? (
        <p>{t`Next: ${whenText(trigger.nextAt, new Date(), timeZone, i18n)}`}</p>
      ) : null}
      {agentView ? (
        <p className="text-xs">
          <bdi>{trigger.name}</bdi>
          {'routine' in trigger.do ? ` · ${trigger.do.routine}` : ''}
        </p>
      ) : null}
    </li>
  );
}

function Limits({ definition: { limits } }: { definition: AgentDefinition }) {
  const { t, i18n } = useLingui();
  const format = formatFor(i18n);
  return (
    <Part title={t`Limits`} hint={t`For each piece of work. It ends when it reaches one.`}>
      <dl className="flex flex-col gap-5">
        <Fact label={t`Open for`}>{daysText(limits.days, i18n)}</Fact>
        <Fact label={t`Runs`}>{format.number(limits.runs)}</Fact>
        <Fact label={t`Messages it sends`}>{format.number(limits.sends)}</Fact>
        <Fact label={t`AI cost`}>
          {format.number(limits.modelUsd, { style: 'currency', currency: 'USD' })}
        </Fact>
      </dl>
    </Part>
  );
}

/** One way it reaches people: from where, what it does there, and how it speaks on a call. */
function Channel({
  kind,
  address,
  definition,
}: {
  kind: AgentChannel;
  address: string | null;
  definition: AgentDefinition;
}) {
  const { t, i18n } = useLingui();
  const does = channelDoes(definition, kind, i18n);
  const phone = kind === 'phone' ? definition.channels.phone : undefined;
  return (
    <Part title={i18n._(channelNames[kind])}>
      <dl className="flex flex-col gap-5">
        <Fact label={kind === 'email' ? t`Address` : t`Number`}>
          {address ? (
            <bdi dir="ltr" className="wrap-anywhere">
              {address}
            </bdi>
          ) : kind === 'email' ? (
            t`Its mailbox is missing`
          ) : (
            t`Its number is missing`
          )}
        </Fact>
        {does ? (
          <Fact label={t({ message: 'What it does', context: 'An agent' })}>{does}</Fact>
        ) : null}
        {phone ? (
          <>
            <Fact label={t`First words`}>
              <p dir="auto" className="whitespace-pre-line wrap-anywhere">
                {phone.greeting}
              </p>
            </Fact>
            <Fact label={t`Instructions for calls`}>
              <Clamped text={phone.instructions} />
            </Fact>
            {phone.toolInstructions ? (
              <Fact label={t`Tool instructions for calls`}>
                <Clamped text={phone.toolInstructions} />
              </Fact>
            ) : null}
          </>
        ) : null}
      </dl>
    </Part>
  );
}

/** Built-in tools by label, and the rest by what their makers say they do. */
function Can({ agent, definition }: { agent: AgentDetail; definition: AgentDefinition }) {
  const { t, i18n } = useLingui();
  const agentView = useAgentView();
  const { extensionTools } = useAgentWords();
  const version = useRunningVersion(agent);
  const recordsOnly = definition.recordsOnlyMembers ?? [];
  const memberName = useMemberNames(recordsOnly);
  // The check of a version reads what its code exports.
  const unknown = !!definition.code && !agent.versionId;
  const builtIn = (kind: ReturnType<typeof toolKind>) =>
    definition.tools
      .filter((name) => toolKind(name) === kind)
      .map((name) => ({ name: name as string, label: i18n._(toolLabels[name]) }));
  const own = [
    ...(definition.extensionTools ?? []).map(({ installationId, name }) => {
      const tool = extensionTools.find(
        (entry) => entry.installationId === installationId && entry.name === name,
      );
      return {
        name,
        label: tool ? firstSentence(tool.description) : t`A tool that is not here now`,
      };
    }),
    ...(version.data?.exports?.tools ?? []).map(({ name, description }) => ({
      name,
      label: firstSentence(description),
    })),
  ];
  const groups = [
    { label: t`Looks things up`, rows: builtIn('reads') },
    { label: t`Changes the workspace`, rows: builtIn('changes') },
    { label: t`Reaches people`, rows: builtIn('reaches') },
    { label: t`Also`, rows: own },
  ].filter(({ rows }) => rows.length);
  return (
    <Part title={t`What the agent can do`}>
      {groups.length ? (
        <dl className="flex flex-col gap-5">
          {groups.map(({ label, rows }) => (
            <Fact key={label} label={label}>
              <ul className="flex list-disc flex-col gap-1 ps-4.5">
                {rows.map(({ name, label }) => (
                  <li key={name} className="wrap-anywhere">
                    <span dir="auto">{label}</span>
                    {agentView ? <span className="text-xs"> · {name}</span> : null}
                  </li>
                ))}
              </ul>
            </Fact>
          ))}
        </dl>
      ) : version.isLoading || version.error || unknown ? null : (
        <p className="text-muted-foreground">
          <Trans>Only what every agent can: keep notes, wait, ask and finish</Trans>
        </p>
      )}
      {version.isLoading ? (
        <Loading>
          <Trans>Loading…</Trans>
        </Loading>
      ) : null}
      {unknown ? (
        <p className="text-muted-foreground">
          <Trans>What its own code can do shows here once the check passes</Trans>
        </p>
      ) : null}
      {version.error ? (
        <QueryError
          error={version.error}
          title={t`Couldn’t load its own tools`}
          retry={() => void version.refetch()}
          retrying={version.isFetching}
        />
      ) : null}
      {recordsOnly.length ? (
        <dl>
          <Fact
            label={
              <WithHint
                label={t`Free times from records only`}
                hint={t`For these people it does not look at a connected calendar.`}
              >
                {t`Free times from records only`}
              </WithHint>
            }
          >
            <bdi className="wrap-anywhere">
              {new Intl.ListFormat(i18n.locale).format(recordsOnly.map(memberName))}
            </bdi>
          </Fact>
        </dl>
      ) : null}
    </Part>
  );
}

/** A newer version, apart from the one that runs. */
function PendingVersion({ agent }: { agent: AgentDetail }) {
  const { t } = useLingui();
  const agentView = useAgentView();
  const pending = agent.pendingVersion;
  if (!pending) return null;
  const keeps = agent.versionId ? t`The version from before keeps running.` : null;
  if (pending.check === 'checking' || pending.check === 'passed')
    return (
      <Notice>
        <Trans>A new version is being checked.</Trans> {keeps}
      </Notice>
    );
  return (
    <Notice warning announce={false}>
      <p>
        {pending.check === 'unavailable'
          ? t`The new version couldn’t be checked.`
          : t`The new version has a problem, so it isn’t used.`}{' '}
        {keeps}
      </p>
      {agentView && pending.problems.length ? (
        <ul className="mt-1 flex flex-col gap-1 text-xs">
          {pending.problems.map(({ code, message, line }) => (
            <li key={`${code}:${line ?? ''}:${message}`} dir="ltr" className="wrap-anywhere">
              {line ? `${line}: ` : ''}
              {message}
            </li>
          ))}
        </ul>
      ) : null}
    </Notice>
  );
}

function Versions({ agent }: { agent: AgentDetail }) {
  const { t, i18n } = useLingui();
  const refresh = useRefreshAgents();
  const { query, loaded, items } = useAgentPages<AgentVersionSummary>({
    key: ['one', agent.id, 'versions', agent.versionId],
    read: (page) => api.agentVersions(agent.id, page),
  });
  const restore = useMutation({
    mutationFn: (version: string) => api.restoreAgentVersion(agent.id, version),
    onSettled: refresh,
  });
  // The one that runs and one that waits are above.
  const earlier = items.filter(({ active, pending }) => !active && !pending);
  return (
    <Part title={t`Earlier versions`}>
      {query.isPending ? (
        <Loading>
          <Trans>Loading…</Trans>
        </Loading>
      ) : null}
      <PagesError query={query} loaded={loaded} title={t`Couldn’t load the earlier versions`} />
      {restore.error ? (
        <Notice error>
          <OperationFailure error={restore.error} />
        </Notice>
      ) : null}
      {loaded && !earlier.length && !query.hasNextPage ? (
        <Empty title={t`No earlier versions`} />
      ) : null}
      {earlier.length ? (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {earlier.map((version) => {
            const when = formatFor(i18n).timestamp(new Date(version.createdAt));
            return (
              <li
                key={version.id}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5"
              >
                <p className="min-w-0 wrap-anywhere">
                  <time dateTime={version.createdAt}>{when}</time>
                  {version.createdBy.name ? (
                    <span className="text-muted-foreground">
                      {' · '}
                      <bdi>{version.createdBy.name}</bdi>
                    </span>
                  ) : null}
                </p>
                {version.check === 'failed' ? (
                  <Badge>{t`Had a problem`}</Badge>
                ) : agent.actions.includes('save_version') ? (
                  <Button
                    touch
                    disabled={restore.isPending}
                    aria-label={t`Restore the version of ${when}`}
                    onClick={() => restore.mutate(version.id)}
                  >
                    <Trans>Restore</Trans>
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <ReadMore
        query={query}
        label={t`Show more versions`}
        failure={t`Couldn’t load more versions`}
      />
    </Part>
  );
}
