import { t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { JobPlanDetail, JobSweep } from '@retainer/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { ListChecks } from 'lucide-react';
import { TimeZoneLine } from '../../accounts/time-zone.js';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Entry, EntryList, EntryText, RelativeTime } from '../../ui/entry.js';
import { Badge, Button, Notice } from '../../ui/index.js';
import { useAutomationCopy } from '../automations/copy.js';
import { OperationFailure } from '../automations/failure.js';
import { AutomationSetup } from '../automations/setup.js';
import { englishI18n } from '../records/words.js';
import { byCursor, QueryError } from '../state.js';
import { linkClass } from './decision.js';
import { jobsKey, notAllowed, useJobWords } from './model.js';
import { blockedText, count, countOf, startText } from './plain.js';
import { TriggerMatches, useDisableTrigger } from './triggers.js';

/** A plan's start rules in words, each with what it matches now and a way to turn it off. */
export function StartRules({ plan }: { plan: JobPlanDetail }) {
  const copy = useAutomationCopy();
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const { objects } = useJobWords();
  const { disable, reviewId } = useDisableTrigger(plan.id);
  const sweeps =
    plan.kind === 'shared' &&
    plan.triggers.some(({ source }) => source.kind === 'schedule' && source.records);
  const canTurnOff = canMutate(session) && plan.status !== 'archived';
  return (
    <>
      <ul className="flex flex-col gap-2">
        {plan.triggers.map((trigger) => {
          const { title, text } = startText(
            trigger.source,
            objects,
            trigger.mode,
            trigger.keyMode,
            i18n,
          );
          return (
            <li key={trigger.id} className="flex flex-col gap-0.5">
              <div className="flex flex-col sm:min-h-8 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                <span className="wrap-anywhere">
                  {trigger.source.kind === 'inbound_call' && trigger.sourceLabel ? (
                    <>
                      <bdi dir="ltr">{trigger.sourceLabel}</bdi>:{' '}
                    </>
                  ) : null}
                  <span className="font-medium text-foreground">{title}</span>
                  {trigger.status === 'disabled' ? t` (Off)` : ''}
                </span>
                {trigger.status === 'enabled' && canTurnOff ? (
                  <button
                    type="button"
                    disabled={disable.isPending}
                    onClick={() => disable.mutate(trigger.id)}
                    className={`shrink-0 self-start whitespace-nowrap max-sm:min-h-11 ${linkClass}`}
                  >
                    {trigger.source.kind === 'inbound_call' ? copy.disableFollowUp : t`Turn off`}
                  </button>
                ) : null}
              </div>
              <span className="wrap-anywhere">{text}</span>
              {trigger.status === 'enabled' ? (
                <TriggerMatches planId={plan.id} source={trigger.source} objects={objects} />
              ) : null}
              {trigger.status === 'blocked' ? (
                <span className="text-destructive">{blockedText(trigger.blockedCode, i18n)}</span>
              ) : null}
            </li>
          );
        })}
      </ul>
      {disable.error ? <Notice error>{<OperationFailure error={disable.error} />}</Notice> : null}
      {reviewId ? <AutomationSetup requestId={reviewId} /> : null}
      {sweeps || plan.triggers.some(({ source }) => source.kind === 'schedule') ? (
        <details className="mt-2">
          <summary className="w-fit cursor-pointer text-foreground underline underline-offset-4 pointer-coarse:min-h-11">
            <Trans>Recent checks</Trans>
          </summary>
          <div className="mt-3 flex flex-col gap-4">
            <TimeZoneLine />
            {sweeps ? <PlanSweeps plan={plan} /> : null}
          </div>
        </details>
      ) : null}
    </>
  );
}

/** Why a matching record got no job, in words, with how many. */
function skippedText(sweep: JobSweep, records: (count: number) => string, i18n = englishI18n()) {
  const parts = [
    sweep.skippedLive
      ? translate(i18n)`${records(sweep.skippedLive)} already had a live job`
      : null,
    sweep.skippedStop ? translate(i18n)`${records(sweep.skippedStop)} matched the stop rule` : null,
    sweep.skippedReentry
      ? translate(i18n)`${records(sweep.skippedReentry)} had a job too recently`
      : null,
    sweep.capped
      ? translate(i18n)`${records(sweep.capped)} wait for the next run (over the limit)`
      : null,
  ].filter((part): part is string => !!part);
  return parts.length
    ? translate(i18n)`Skipped: ${parts.join('; ')}.`
    : translate(i18n)`Nothing skipped.`;
}

/** The latest runs of a "for each record that matches" schedule, with what each started. */
function PlanSweeps({ plan }: { plan: JobPlanDetail }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const { objects } = useJobWords();
  const sweeps = useInfiniteQuery({
    queryKey: [...jobsKey(session.workspace.id), 'plan', plan.id, 'sweeps'],
    queryFn: ({ pageParam, signal }) =>
      api.jobPlanSweeps(
        plan.id,
        { limit: 10, ...(pageParam ? { cursor: pageParam } : {}) },
        signal,
      ),
    ...byCursor,
    retry: false,
  });
  if (sweeps.error && notAllowed(sweeps.error)) return null;
  const rows = sweeps.data?.pages.flatMap(({ items }) => items) ?? [];
  const objectOf = (triggerId: string) => {
    const source = plan.triggers.find(({ id }) => id === triggerId)?.source;
    return source?.kind === 'schedule' ? source.records?.objectTypeId : undefined;
  };
  return (
    <section className="space-y-2" aria-label={t`Recent checks for matching records`}>
      {sweeps.error ? (
        <QueryError
          error={sweeps.error}
          title={t`Couldn’t load scheduled runs`}
          retry={() => void sweeps.refetch()}
          retrying={sweeps.isFetching}
        />
      ) : null}
      {sweeps.data && !rows.length ? (
        <p className="text-sm text-muted-foreground">
          <Trans>No check has run yet. The first runs at the next scheduled time.</Trans>
        </p>
      ) : null}
      <EntryList label={t`Recent checks`}>
        {rows.map((sweep) => {
          const records = (n: number) => countOf(objects, objectOf(sweep.triggerId), n, i18n);
          return (
            <Entry
              key={sweep.id}
              icon={ListChecks}
              title={
                <>
                  <span className="font-medium">
                    <Trans>Started</Trans> {count(sweep.started, 'job', i18n)}
                  </span>
                  {sweep.finishedAt ? null : (
                    <Badge>
                      <Trans>Still running</Trans>
                    </Badge>
                  )}
                </>
              }
              time={<RelativeTime at={sweep.tickAt} />}
            >
              <EntryText>
                {records(sweep.matched)} <Trans>matched.</Trans> {skippedText(sweep, records, i18n)}
              </EntryText>
            </Entry>
          );
        })}
      </EntryList>
      {sweeps.hasNextPage ? (
        <Button disabled={sweeps.isFetchingNextPage} onClick={() => void sweeps.fetchNextPage()}>
          <Trans>Earlier checks</Trans>
        </Button>
      ) : null}
    </section>
  );
}
