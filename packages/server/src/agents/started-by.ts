import type { Tx } from '../db/tx.js';

/**
 * `startedBy` of the assignment `j`, as `ctx.assignment` and the owner of a chat give it.
 * Its first start says so: a later one only woke it.
 */
export const startedBy = (tx: Tx) => tx`(select case
    when i.payload ? 'trigger'
      then jsonb_build_object('kind','trigger','trigger',i.payload#>>'{trigger,name}')
    when i.payload ? 'startedByJob'
      then jsonb_build_object('kind','assignment','trigger',null)
    else jsonb_build_object('kind','member','trigger',null) end
  from job_inbox i where i.workspace_id=j.workspace_id and i.job_id=j.id and i.kind='start'
  order by i.seq limit 1)`;
