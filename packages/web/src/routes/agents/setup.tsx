import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentDefinition, AgentDetail, AgentVersionSummary } from '@retainer/shared';
import { useMutation } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { api } from '../../api/client.js';
import { useTimeZone } from '../../api/time-zone.js';
import { useMemberNames } from '../../fields/member/member.js';
import { formatFor, isolate } from '../../locales/format.js';
import { Badge, Button, CodeBlock, Disclosure, Loading, Notice, WithHint } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';
import { stopsWhenText, whenText } from '../jobs/plain.js';
import { QueryError, ReadMore } from '../state.js';
import { useAgentView } from '../view.js';
import { PagesError } from './parts.js';
import { useAgentPages, useAgentWords, useRefreshAgents, useRunningVersion } from './state.js';
import {
  agentTriggerText,
  blockedTriggerText,
  daysText,
  firstSentence,
  toolLabels,
} from './words.js';

/** What the agent's definition says, in plain rows. None of it is generated text. */
export function AgentSetup({ agent }: { agent: AgentDetail }) {
  const { t, i18n } = useLingui();
  const agentView = useAgentView();
  const { definition } = agent;
  const { query, loaded, objects, numbers } = useAgentWords();
  const { data: timeZone } = useTimeZone();
  const now = new Date();
  const format = formatFor(i18n);
  const numberOf = (id: string | undefined) => numbers.find((entry) => entry.id === id)?.number;
  const { email, whatsapp, phone } = definition?.channels ?? {};
  const button = definition?.recordAction;
  const buttonOn = button && objects.get(button.objectTypeId)?.view.labelPlural;
  const recordsOnly = definition?.recordsOnlyMembers ?? [];
  const memberName = useMemberNames(recordsOnly);
  const stop = definition?.stop && stopsWhenText({ stopWhen: definition.stop }, objects, i18n);
  return (
    <section aria-label={t`Setup`} className="flex min-w-0 max-w-3xl flex-col gap-6 text-sm">
      {agent.pendingVersion ? <PendingVersion agent={agent} /> : null}
      {agent.description ? (
        <p dir="auto" className="w-fit max-w-full whitespace-pre-line wrap-anywhere">
          {agent.description}
        </p>
      ) : null}
      {definition && !loaded && query.error ? (
        <QueryError
          error={query.error}
          title={t`Couldn’t load the setup`}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : definition && !loaded ? (
        <Loading>
          <Trans>Loading…</Trans>
        </Loading>
      ) : definition ? (
        <>
          <Part title={t`Starts when`}>
            {agent.triggers.length || button ? (
              <ul className="flex flex-col gap-3">
                {agent.triggers.map((trigger) => {
                  const { title, text } = agentTriggerText(trigger, objects, i18n);
                  return (
                    <li key={trigger.name}>
                      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium wrap-anywhere">
                        <bdi>{title}</bdi>
                        {trigger.state === 'blocked' ? (
                          <Badge tone="error">{t`Blocked`}</Badge>
                        ) : null}
                      </p>
                      {text ? <p className="text-muted-foreground wrap-anywhere">{text}</p> : null}
                      {'start' in trigger.do ? (
                        <p
                          dir="auto"
                          className="w-fit max-w-full text-muted-foreground wrap-anywhere"
                        >
                          {trigger.do.start.goal}
                        </p>
                      ) : null}
                      {trigger.state === 'blocked' ? (
                        <p>{blockedTriggerText(trigger.blocked?.code, i18n)}</p>
                      ) : null}
                      {trigger.nextAt && agent.state === 'on' ? (
                        <p className="text-muted-foreground">
                          {t`Next: ${whenText(trigger.nextAt, now, timeZone, i18n)}`}
                        </p>
                      ) : null}
                      {agentView ? (
                        <p className="text-xs text-muted-foreground">
                          <bdi>{trigger.name}</bdi>
                          {'routine' in trigger.do ? ` · ${trigger.do.routine}` : ''}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
                {button ? (
                  <li>
                    <p className="font-medium wrap-anywhere">
                      {t`Someone presses “${isolate(button.label)}”`}
                    </p>
                    {buttonOn ? (
                      <p className="text-muted-foreground wrap-anywhere">
                        {t`The button is on: ${isolate(buttonOn)}`}
                      </p>
                    ) : null}
                    <p dir="auto" className="w-fit max-w-full text-muted-foreground wrap-anywhere">
                      {button.goal}
                    </p>
                  </li>
                ) : null}
              </ul>
            ) : (
              <p className="text-muted-foreground">
                <Trans>Someone gives it a task</Trans>
              </p>
            )}
          </Part>
          <Part title={t`Reaches people by`}>
            {email || whatsapp || phone ? (
              <ul className="flex flex-col gap-1">
                {email ? (
                  <Reach
                    label={t`Email`}
                    value={agent.mailbox?.label ?? t`Its mailbox is missing`}
                  />
                ) : null}
                {whatsapp ? (
                  <Reach
                    label={t`WhatsApp`}
                    value={numberOf(whatsapp.numberId) ?? t`Its number is missing`}
                  />
                ) : null}
                {phone ? (
                  <Reach
                    label={t`Phone`}
                    value={numberOf(phone.numberId) ?? t`Its number is missing`}
                  />
                ) : null}
              </ul>
            ) : (
              <p className="text-muted-foreground">
                <Trans>It contacts nobody</Trans>
              </p>
            )}
          </Part>
          <Can agent={agent} definition={definition} />
          {recordsOnly.length ? (
            <Part
              title={t`Free times from records only`}
              hint={t`For these people it does not look at a connected calendar.`}
            >
              <p className="wrap-anywhere">
                <bdi>{new Intl.ListFormat(i18n.locale).format(recordsOnly.map(memberName))}</bdi>
              </p>
            </Part>
          ) : null}
          {stop ? <Part title={t`Stops when`}>{stop}</Part> : null}
          <Part title={t`Limits`} hint={t`For each piece of work. It ends when it reaches one.`}>
            <ul className="flex flex-col gap-1">
              <Reach label={t`Open for`} value={daysText(definition.limits.days, i18n)} />
              <Reach label={t`Runs`} value={format.number(definition.limits.runs)} />
              <Reach label={t`Messages it sends`} value={format.number(definition.limits.sends)} />
              <Reach
                label={t`AI cost`}
                value={format.number(definition.limits.modelUsd, {
                  style: 'currency',
                  currency: 'USD',
                })}
              />
            </ul>
          </Part>
          <Disclosure summary={t`Instructions`}>
            <p dir="auto" className="w-fit max-w-full whitespace-pre-wrap py-1 wrap-anywhere">
              {definition.instructions}
            </p>
          </Disclosure>
          {phone ? (
            <Disclosure summary={t`Instructions for calls`}>
              <p dir="auto" className="w-fit max-w-full whitespace-pre-wrap py-1 wrap-anywhere">
                {phone.greeting ? `${phone.greeting}\n\n` : ''}
                {phone.instructions}
              </p>
            </Disclosure>
          ) : null}
          {phone?.toolInstructions ? (
            <Disclosure summary={t`Tool instructions for calls`}>
              <p dir="auto" className="w-fit max-w-full whitespace-pre-wrap py-1 wrap-anywhere">
                {phone.toolInstructions}
              </p>
            </Disclosure>
          ) : null}
          {agentView && definition.code ? (
            <CodeBlock code={definition.code} summary={t`Code`} />
          ) : null}
        </>
      ) : null}
      <Versions agent={agent} />
    </section>
  );
}

function Part({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <WithHint label={title} hint={hint}>
        <h2 className="font-semibold">{title}</h2>
      </WithHint>
      {children}
    </section>
  );
}

const Reach = ({ label, value }: { label: string; value: string }) => (
  <li className="flex flex-wrap gap-x-2">
    <span className="text-muted-foreground">{label}</span>
    <bdi className="wrap-anywhere">{value}</bdi>
  </li>
);

/** Built-in tools by label, and the rest by what their makers say they do. */
function Can({ agent, definition }: { agent: AgentDetail; definition: AgentDefinition }) {
  const { t, i18n } = useLingui();
  const agentView = useAgentView();
  const { extensionTools } = useAgentWords();
  const version = useRunningVersion(agent);
  // The check of a version reads what its code exports.
  const unknown = !!definition.code && !agent.versionId;
  const rows = [
    ...definition.tools.map((name) => ({ name: name as string, label: i18n._(toolLabels[name]) })),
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
  return (
    <Part title={t({ message: 'Can', context: 'What an agent can do' })}>
      {rows.length ? (
        <ul className="flex list-disc flex-col gap-1 ps-4.5">
          {rows.map(({ name, label }) => (
            <li key={name} className="wrap-anywhere">
              <span dir="auto">{label}</span>
              {agentView ? <span className="text-xs text-muted-foreground"> · {name}</span> : null}
            </li>
          ))}
        </ul>
      ) : version.isLoading ? (
        <Loading>
          <Trans>Loading…</Trans>
        </Loading>
      ) : version.error || unknown ? null : (
        <p className="text-muted-foreground">
          <Trans>Only what every agent can: keep notes, wait, ask and finish</Trans>
        </p>
      )}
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
  if (loaded && !earlier.length && !query.hasNextPage) return null;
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
