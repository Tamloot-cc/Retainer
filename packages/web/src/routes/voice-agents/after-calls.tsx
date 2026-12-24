import { Trans, useLingui } from '@lingui/react/macro';
import { useInfiniteQuery } from '@tanstack/react-query';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { Badge, Loading } from '../../ui/index.js';
import { useAutomationCopy } from '../automations/copy.js';
import { AutomationLink } from '../automations/link.js';
import { type useAutomationChanges, useChangeLabel } from '../automations/manage.js';
import { useSimple } from '../developer.js';
import { linkClass } from '../jobs/decision.js';
import { byCursor, QueryError, ReadMore } from '../state.js';

/** The automations after each call, each once with its controls, then those that call people. */
export function AfterCalls({
  id,
  changes,
}: {
  id: string;
  changes: ReturnType<typeof useAutomationChanges>;
}) {
  const { t } = useLingui();
  const simple = useSimple();
  const { session } = useWorkspace();
  const query = useInfiniteQuery({
    queryKey: [session.workspace.id, 'automations', 'voice', id, session.actor, session.scopes],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.voiceUsedBy(id, {
          cursor: context.pageParam,
          signal: context.signal,
        }),
      ),
    ...byCursor,
    enabled: !!session.jobsAvailable,
  });
  const items =
    !query.error || isTransientReadError(query.error)
      ? (query.data?.pages.flatMap((page) => page.items) ?? [])
      : [];
  const followUps = [
    ...new Map(
      items
        .flatMap(({ followUps }) => followUps ?? [])
        .filter(({ owned }) => !owned)
        .map((item) => [item.planId, item]),
    ).values(),
  ];
  const uses = items.filter(({ followUps }) => !followUps?.length);
  const copy = useAutomationCopy();
  const changeLabel = useChangeLabel();
  if (!session.jobsAvailable || (query.isSuccess && !items.length)) return null;
  const controlsOf = (planId: string) => {
    const triggers = changes.details?.voice?.followUps
      .filter((binding) => binding.planId === planId)
      .map(({ triggerId }) => triggerId);
    return changes.controls.filter(
      ({ component, action }) =>
        (!simple || ['pause', 'resume'].includes(action)) &&
        component.kind === 'follow_up' &&
        triggers?.includes(component.triggerId),
    );
  };
  return (
    <>
      <section
        aria-label={t`Other automations after a call`}
        className="flex flex-col gap-3 has-[h2:only-child]:hidden"
      >
        <h2 className="border-b border-border pb-2 text-base font-semibold">
          <Trans>Other automations after a call</Trans>
        </h2>
        {query.error && !query.isFetchNextPageError && (
          <QueryError
            error={query.error}
            title={t`Couldn’t load what happens after calls`}
            retry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        )}
        {query.isPending && (
          <Loading>
            <Trans>Loading automations…</Trans>
          </Loading>
        )}
        {followUps.length > 0 && (
          <ul className="flex flex-col gap-5 text-sm">
            {followUps.map((followUp) => (
              <li
                key={followUp.planId}
                className="flex flex-col gap-x-6 gap-y-2 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2">
                    <AutomationLink
                      target={{ kind: 'plan', id: followUp.planId }}
                      className={linkClass}
                    >
                      <bdi>{followUp.name ?? copy.untitled}</bdi>
                    </AutomationLink>
                    <Badge tone={followUp.state === 'active' ? 'success' : 'neutral'}>
                      {copy.followUpState[followUp.state]}
                    </Badge>
                  </p>
                  <p dir="auto" className="text-muted-foreground wrap-anywhere">
                    {[
                      followUp.goal,
                      followUp.member &&
                        `${copy.actingFor} ${followUp.member}${followUp.accounts.length ? ` (${followUp.accounts.join(', ')})` : ''}`,
                      followUp.lastJobOutcome &&
                        `${copy.lastJobOutcome}: ${followUp.lastJobOutcome}`,
                    ]
                      .filter((part): part is string => !!part)
                      .map((part) => (/[.!?]$/.test(part) ? part : `${part}.`))
                      .join(' ')}
                  </p>
                  {followUp.attention.length > 0 && (
                    <p className="text-warning">
                      {followUp.attention.map((reason) => copy.reasons[reason]).join(' · ')}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap gap-4">
                  {controlsOf(followUp.planId).map((option) => (
                    <button
                      key={JSON.stringify([option.component, option.action])}
                      type="button"
                      className={linkClass}
                      disabled={changes.pending}
                      onClick={() => changes.run(option)}
                    >
                      {option.action === 'remove_follow_up'
                        ? copy.remove
                        : changeLabel(option, simple)}
                    </button>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      {uses.length > 0 && (
        <section aria-label={t`Calls people for`} className="flex flex-col gap-3">
          <h2 className="border-b border-border pb-2 text-base font-semibold">
            <Trans>Calls people for</Trans>
          </h2>
          <ul className="flex flex-col gap-2 text-sm">
            {uses.map(({ ref, name }) => (
              <li key={ref.id}>
                <AutomationLink target={ref} className={linkClass}>
                  <bdi>{name ?? copy.untitled}</bdi>
                </AutomationLink>
              </li>
            ))}
          </ul>
        </section>
      )}
      <ReadMore
        query={query}
        label={t`More automations`}
        failure={t`Couldn’t load more automations`}
      />
    </>
  );
}
