import type { JobTrigger } from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { TimeZoneLine } from '../../accounts/time-zone.js';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Badge, Button, Notice } from '../../ui/index.js';
import { jobsKey } from './model.js';
import { scheduleText } from './plain.js';

export function JobTriggers({ planId, triggers }: { planId: string; triggers: JobTrigger[] }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const disable = useMutation({
    mutationFn: (triggerId: string) => api.disableJobTrigger(planId, triggerId),
    onSuccess: () => void client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
  });
  return (
    <section className="space-y-2">
      <h2 className="font-semibold">Existing triggers</h2>
      {triggers.some(({ source }) => source.kind === 'schedule') ? <TimeZoneLine /> : null}
      {disable.error ? <Notice error>{disable.error.message}</Notice> : null}
      <ul className="divide-y divide-border">
        {triggers.map((trigger) => {
          const source = trigger.source;
          const title =
            source.kind === 'schedule'
              ? scheduleText(source.cron)
              : source.kind === 'record_event'
                ? 'New record activity'
                : source.operation === 'create'
                  ? 'Record created'
                  : 'Record updated';
          return (
            <li key={trigger.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <span>
                {title}
                {trigger.sourceLabel ? ` · ${trigger.sourceLabel}` : ''}
              </span>
              <Badge>{trigger.status}</Badge>
              {trigger.status === 'enabled' && canMutate(session, 'admin') ? (
                <Button
                  variant="outline"
                  size="small"
                  disabled={disable.isPending}
                  onClick={() => disable.mutate(trigger.id)}
                >
                  Disable
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
