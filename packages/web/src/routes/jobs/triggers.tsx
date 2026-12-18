import type { JobTrigger, JobTriggerSource } from '@retainer/shared';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { TimeZoneLine } from '../../accounts/time-zone.js';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Badge, Button, Notice } from '../../ui/index.js';
import { automationCopy } from '../automations/copy.js';
import { AutomationSetup } from '../automations/setup.js';
import { linkClass } from './decision.js';
import { jobsKey, useJobWords } from './model.js';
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
  const [open, setOpen] = useState(false);
  const examples = useId();
  const preview = useMatches(planId, source);
  if (preview.fetchStatus === 'idle' && preview.isPending) return null;
  if (preview.isPending) return <p className="text-sm text-muted-foreground">Counting matches…</p>;
  if (preview.error)
    return (
      <p className="text-sm text-destructive">Couldn’t count matches: {preview.error.message}</p>
    );
  const { matched, wouldStart, sample } = preview.data;
  const objectId = matchedObject(source);
  const names = sample.map(({ label }) => label ?? 'Untitled record');
  // Only a schedule starts jobs from what matches; the others wait for a change or a message.
  const starts =
    predict && source.kind === 'schedule' && matched
      ? ` The next run would start ${wouldStart} job${wouldStart === 1 ? '' : 's'}.`
      : '';
  return (
    <div className="text-sm text-muted-foreground">
      <p>
        Matches {countOf(objects, objectId, matched)} now.{starts}{' '}
        {names.length > 0 ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={examples}
            className={linkClass}
            onClick={() => setOpen(!open)}
          >
            {open ? 'Hide examples' : 'See examples'}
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
  const source = sources.find(namesRecords);
  const { data } = useMatches(planId, source, wanted);
  if (!source || !data) return null;
  return `${countOf(objects, matchedObject(source), data.matched)} ${data.matched === 1 ? 'matches' : 'match'} now.`;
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
      const target = { kind: 'plan', id: planId } as const;
      const detail = await api.getAutomation(target);
      const review = await api.requestAutomationChange({
        target,
        action: 'disable',
        component: { kind: 'rule', triggerId },
        expectedRevision: detail.revision,
        idempotencyKey: crypto.randomUUID(),
      });
      setReviewId(review.requestId);
    },
    onSuccess: () => void client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
  });
  return { disable, reviewId };
}

export const statusWords = { enabled: 'On', disabled: 'Off', blocked: 'Blocked' } as const;

const skippedCallText: Record<string, string> = {
  authority_unavailable: 'The acting member or an approved account was unavailable.',
  call_before_enablement: 'The call began before follow-up was enabled.',
  cause_loop: 'The event came from this automation.',
  customer_changed: 'The original customer link changed.',
  customer_unresolved: 'The caller could no longer be identified with confidence.',
  discarded_by_admin: 'An admin discarded held work.',
  ineligible_call: 'The conversation did not qualify as an answered call.',
  plan_capacity: 'The plan reached its live job limit.',
  settled_for_jobs: 'The callback went to the originating job.',
  stop_rule: 'The contact matched the plan’s stop condition.',
  trigger_inactive: 'The follow-up rule was inactive.',
};

/** A plan's triggers in words, with how many records each matches now. */
export function JobTriggers({
  planId,
  triggers,
  title = 'When it starts and wakes',
}: {
  planId: string;
  triggers: JobTrigger[];
  title?: string;
}) {
  const { session } = useWorkspace();
  const { objects } = useJobWords();
  const { disable, reviewId } = useDisableTrigger(planId);
  return (
    <section className="space-y-2" aria-label={title}>
      <h2 className="font-semibold">{title}</h2>
      {triggers.some(({ source }) => source.kind === 'schedule') ? <TimeZoneLine /> : null}
      {disable.error ? <Notice error>{disable.error.message}</Notice> : null}
      {reviewId && <AutomationSetup requestId={reviewId} />}
      <ul className="divide-y divide-border">
        {triggers.map((trigger) => {
          const { title, text } = startText(trigger.source, objects, trigger.mode, trigger.keyMode);
          return (
            <li key={trigger.id} className="space-y-1 py-2 text-sm">
              <div className="flex flex-wrap items-start gap-2">
                <Badge tone={trigger.status === 'blocked' ? 'error' : 'neutral'}>
                  {statusWords[trigger.status]}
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
                    {trigger.source.kind === 'inbound_call'
                      ? automationCopy().disableFollowUp
                      : 'Turn off'}
                  </Button>
                ) : null}
              </div>
              {trigger.lastSkippedReason && (
                <p className="text-muted-foreground">
                  Last skipped call ·{' '}
                  {skippedCallText[trigger.lastSkippedReason] ??
                    blockedText(trigger.lastSkippedReason)}
                </p>
              )}
              {trigger.status === 'blocked' ? (
                <Notice error announce={false}>
                  {blockedText(trigger.blockedCode)}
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
