import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { JobTrigger, JobTriggerSource } from '@retainer/shared';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { TimeZoneLine } from '../../accounts/time-zone.js';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Badge, Button, Notice } from '../../ui/index.js';
import { useAutomationCopy } from '../automations/copy.js';
import { OperationFailure } from '../automations/failure.js';
import { AutomationSetup } from '../automations/setup.js';
import { linkClass } from './decision.js';
import { jobsKey, requestPlanChange, useJobWords } from './model.js';
import { blockedText, countOf, type JobObjects, startText } from './plain.js';

/** Whether a trigger names records, so it can say how many match now. */
export const namesRecords = (source: JobTriggerSource) =>
  source.kind === 'schedule'
    ? !!source.records
    : source.kind === 'record_event'
      ? !!source.focus
      : source.kind === 'record_change' && !!source.filter;

/** The records a trigger matches now and how many jobs it would start (jobs-upgrade §7.3). */
export function TriggerMatches({
  planId,
  source,
  objects,
  predict = true,
}: {
  planId: string;
  source: JobTriggerSource;
  objects: JobObjects;
  /**
   * Whether to say how many jobs the next run would start. The preview applies
   * the active version's stop rule, so a draft's card says only what matches.
   */
  predict?: boolean;
}) {
  const { t, i18n } = useLingui();
  const [open, setOpen] = useState(false);
  const examples = useId();
  const preview = useMatches(planId, source);
  if (preview.fetchStatus === 'idle' && preview.isPending) return null;
  if (preview.isPending)
    return (
      <p className="text-sm text-muted-foreground">
        <Trans>Counting matches…</Trans>
      </p>
    );
  if (preview.error)
    return (
      <p className="text-sm text-destructive">
        <Trans>Couldn’t count matches:</Trans> {<OperationFailure error={preview.error} />}
      </p>
    );
  const { matched, wouldStart, sample } = preview.data;
  const objectId = matchedObject(source);
  const names = sample.map(({ label }) => label ?? t`Untitled record`);
  // Only a schedule starts jobs from what matches; the others wait for a change or a message.
  const starts =
    predict && source.kind === 'schedule' && matched
      ? t` The next run would start ${wouldStart}.`
      : '';
  return (
    <div className="text-sm text-muted-foreground">
      <p>
        {t`Matches ${countOf(objects, objectId, matched, i18n)} now.`}
        {starts}{' '}
        {names.length > 0 ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={examples}
            className={linkClass}
            onClick={() => setOpen(!open)}
          >
            {open ? t`Hide examples` : t`See examples`}
          </button>
        ) : null}
      </p>
      {open ? (
        <p id={examples} className="wrap-anywhere">
          {names.join(', ')}
        </p>
      ) : null}
    </div>
  );
}

const matchedObject = (source: JobTriggerSource) =>
  source.kind === 'schedule'
    ? source.records?.objectTypeId
    : source.kind === 'record_event'
      ? source.focus?.objectTypeId
      : source.objectTypeId;

/** What a start rule matches now. One read, shared by everything on the page that counts it. */
function useMatches(planId: string, source: JobTriggerSource | undefined, wanted = true) {
  const { session } = useWorkspace();
  return useQuery({
    // Under the jobs key: stopping jobs or approving a version changes what would start.
    queryKey: [...jobsKey(session.workspace.id), 'trigger-preview', planId, source],
    queryFn:
      source && wanted && namesRecords(source) && canMutate(session)
        ? () => api.previewJobTrigger(planId, source)
        : skipToken,
    retry: false,
  });
}

/** "6 tasks match now.", for the first rule that names records. */
export function useMatchCount(
  planId: string,
  sources: JobTriggerSource[],
  objects: JobObjects,
  wanted: boolean,
) {
  const { t, i18n } = useLingui();
  const source = sources.find(namesRecords);
  const { data } = useMatches(planId, source, wanted);
  if (!source || !data) return null;
  const shown = countOf(objects, matchedObject(source), data.matched, i18n);
  return data.matched === 1 ? t`${shown} matches now.` : t`${shown} match now.`;
}

/** Turns off one of a plan's triggers; in accounts mode it prepares a change to review. */
export function useDisableTrigger(planId: string) {
  const { session, accounts } = useWorkspace();
  const [reviewId, setReviewId] = useState<string>();
  const client = useQueryClient();
  const disable = useMutation({
    mutationFn: async (triggerId: string) => {
      if (!accounts) {
        await api.disableJobTrigger(planId, triggerId);
        return;
      }
      const review = await requestPlanChange(planId, 'disable', { kind: 'rule', triggerId });
      setReviewId(review.requestId);
    },
    onSuccess: () => void client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
  });
  return { disable, reviewId };
}

export const statusWords = { enabled: msg`On`, disabled: msg`Off`, blocked: msg`Blocked` } as const;

const skippedCallText: Record<string, MessageDescriptor> = {
  authority_unavailable: msg`The acting member or an approved account was unavailable.`,
  call_before_enablement: msg`The call began before follow-up was enabled.`,
  cause_loop: msg`The event came from this automation.`,
  customer_changed: msg`The original customer link changed.`,
  customer_unresolved: msg`The caller could no longer be identified with confidence.`,
  discarded_by_admin: msg`An admin discarded held work.`,
  ineligible_call: msg`The conversation did not qualify as an answered call.`,
  plan_capacity: msg`The automation reached its limit of work in progress.`,
  settled_for_jobs: msg`The callback went to whoever it is about.`,
  stop_rule: msg`The contact matched the automation’s stop condition.`,
  trigger_inactive: msg`The follow-up rule was inactive.`,
};

/** A plan's triggers in words, with how many records each matches now. */
export function JobTriggers({ planId, triggers }: { planId: string; triggers: JobTrigger[] }) {
  const copy = useAutomationCopy();
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const { objects } = useJobWords();
  const { disable, reviewId } = useDisableTrigger(planId);
  return (
    <section className="space-y-2" aria-label={t`When it starts and wakes`}>
      <h2 className="font-semibold">
        <Trans>When it starts and wakes</Trans>
      </h2>
      {triggers.some(({ source }) => source.kind === 'schedule') ? <TimeZoneLine /> : null}
      {disable.error ? <Notice error>{<OperationFailure error={disable.error} />}</Notice> : null}
      {reviewId && <AutomationSetup requestId={reviewId} />}
      <ul className="divide-y divide-border">
        {triggers.map((trigger) => {
          const { title, text } = startText(
            trigger.source,
            objects,
            trigger.mode,
            trigger.keyMode,
            i18n,
          );
          return (
            <li key={trigger.id} className="space-y-1 py-2 text-sm">
              <div className="flex flex-wrap items-start gap-2">
                <Badge
                  tone={
                    trigger.status === 'blocked'
                      ? 'error'
                      : trigger.status === 'enabled'
                        ? 'quiet'
                        : 'neutral'
                  }
                >
                  {i18n._(statusWords[trigger.status])}
                </Badge>
                <div className="min-w-0 flex-1 space-y-0.5">
                  {trigger.source.kind === 'inbound_call' && trigger.sourceLabel && (
                    <p>
                      <bdi dir="ltr">{trigger.sourceLabel}</bdi>
                    </p>
                  )}
                  <p className="font-medium">{title}</p>
                  <p className="text-muted-foreground">{text}</p>
                </div>
                {trigger.status === 'enabled' && canMutate(session) ? (
                  <Button
                    touch
                    variant="outline"
                    size="small"
                    disabled={disable.isPending}
                    onClick={() => disable.mutate(trigger.id)}
                  >
                    {trigger.source.kind === 'inbound_call' ? copy.disableFollowUp : t`Turn off`}
                  </Button>
                ) : null}
              </div>
              {trigger.lastSkippedReason && (
                <p className="text-muted-foreground">
                  <Trans>Last skipped call ·</Trans>{' '}
                  {(skippedCallText[trigger.lastSkippedReason]
                    ? i18n._(skippedCallText[trigger.lastSkippedReason]!)
                    : undefined) ?? blockedText(trigger.lastSkippedReason, i18n)}
                </p>
              )}
              {trigger.status === 'blocked' ? (
                <Notice error announce={false}>
                  {blockedText(trigger.blockedCode, i18n)}
                </Notice>
              ) : trigger.status === 'enabled' ? (
                <TriggerMatches planId={planId} source={trigger.source} objects={objects} />
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
