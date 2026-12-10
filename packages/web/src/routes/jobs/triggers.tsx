import type { JobTrigger, JobTriggerSource } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { TimeZoneLine } from '../../accounts/time-zone.js';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Badge, Button, Notice } from '../../ui/index.js';
import { jobsKey, useJobWords } from './model.js';
import { countOf, type JobObjects, triggerText } from './plain.js';

/** Whether a trigger names records, so it can say how many match now. */
export const namesRecords = (source: JobTriggerSource) =>
  source.kind === 'schedule'
    ? !!source.records
    : source.kind === 'record_event'
      ? !!source.focus
      : !!source.filter;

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
  const { session } = useWorkspace();
  const enabled = namesRecords(source) && canMutate(session);
  const preview = useQuery({
    queryKey: [...jobsKey(session.workspace.id), 'trigger-preview', planId, source],
    queryFn: () => api.previewJobTrigger(planId, source),
    enabled,
    retry: false,
  });
  if (!enabled || preview.isPending) return null;
  if (preview.error)
    return (
      <p className="text-sm text-destructive">Couldn’t count matches: {preview.error.message}</p>
    );
  const { matched, wouldStart, sample } = preview.data;
  const objectId =
    source.kind === 'schedule'
      ? source.records?.objectTypeId
      : source.kind === 'record_event'
        ? source.focus?.objectTypeId
        : source.objectTypeId;
  const names = sample.map(({ label }) => label ?? 'Untitled record');
  // Only a schedule starts jobs from what matches; the others wait for a change or a message.
  const starts =
    predict && source.kind === 'schedule' && matched
      ? ` The next run would start ${wouldStart} job${wouldStart === 1 ? '' : 's'}.`
      : '';
  return (
    <p className="text-sm text-muted-foreground">
      Matches {countOf(objects, objectId, matched)} now.{starts}
      {names.length ? ` For example: ${names.join(', ')}.` : ''}
    </p>
  );
}

const statusWords = { enabled: 'On', disabled: 'Off', blocked: 'Blocked' } as const;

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
  const client = useQueryClient();
  const { objects } = useJobWords();
  const disable = useMutation({
    mutationFn: (triggerId: string) => api.disableJobTrigger(planId, triggerId),
    onSuccess: () => void client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
  });
  return (
    <section className="space-y-2" aria-label={title}>
      <h2 className="font-semibold">{title}</h2>
      {triggers.some(({ source }) => source.kind === 'schedule') ? <TimeZoneLine /> : null}
      {disable.error ? <Notice error>{disable.error.message}</Notice> : null}
      <ul className="divide-y divide-border">
        {triggers.map((trigger) => (
          <li key={trigger.id} className="space-y-1 py-2 text-sm">
            <div className="flex flex-wrap items-start gap-2">
              <Badge tone={trigger.status === 'blocked' ? 'error' : 'neutral'}>
                {statusWords[trigger.status]}
              </Badge>
              <div className="min-w-0 flex-1 space-y-0.5">
                {triggerText(trigger.source, objects, trigger.mode, trigger.keyMode).map((line) => (
                  <p key={line}>{line}</p>
                ))}
              </div>
              {trigger.status === 'enabled' && canMutate(session, 'admin') ? (
                <Button
                  variant="outline"
                  size="small"
                  disabled={disable.isPending}
                  onClick={() => disable.mutate(trigger.id)}
                >
                  Turn off
                </Button>
              ) : null}
            </div>
            {trigger.status === 'blocked' ? (
              <Notice error announce={false}>
                {trigger.blockedCode === 'invalid_filter'
                  ? 'Its filter no longer fits this workspace’s fields, so it starts nothing. Ask the agent to fix the plan.'
                  : trigger.blockedCode === 'cursor_expired'
                    ? 'It fell too far behind new messages and events, so it stopped listening. Ask the agent to set it up again.'
                    : 'It is blocked and starts nothing. Ask the agent to fix the plan.'}
              </Notice>
            ) : trigger.status === 'enabled' ? (
              <TriggerMatches planId={planId} source={trigger.source} objects={objects} />
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
