import type { AgentStartedBy } from '@retainer/shared';
import type { Tx } from '../db/tx.js';

/**
 * `startedBy` of the assignment `j`, as `ctx.assignment` and the owner of a chat give it.
 * Its first start says so: a later one only woke it.
 */
export const startedBy = (tx: Tx) => tx<AgentStartedBy[]>`(select jsonb_build_object(
    'kind',case when i.payload ? 'trigger' then 'trigger'
      when i.payload ? 'startedByJob' then 'assignment' else 'member' end,
    'trigger',i.payload#>>'{trigger,name}')
  from job_inbox i where i.workspace_id=j.workspace_id and i.job_id=j.id and i.kind='start'
  order by i.seq limit 1)`;
