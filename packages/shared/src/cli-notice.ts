/** Original event arguments for CLI history. The stored English digest is kept for email and older rows. */
export type CliNoticeEvent =
  | {
      type:
        | 'created_records'
        | 'upserted_records'
        | 'updated_records'
        | 'remembered_facts'
        | 'linked_events'
        | 'created_events'
        | 'prepared_automation_work'
        | 'changed_job_plans'
        | 'changed_jobs'
        | 'prepared_job_plans'
        | 'changed_agents'
        | 'changed_assignments'
        | 'changed_views'
        | 'changed_dashboards'
        | 'undid_change'
        | 'changed_pages'
        | 'revealed_page_link';
      target?: string;
    }
  | { type: 'workspace_decision'; method: string; path: string }
  | { type: 'workspace_agent_write' }
  | { type: 'workspace_agent_send'; tool: string }
  | { type: 'renamed_workspace'; before: string; after: string }
  | { type: 'deleted_workspace'; name: string }
  | { type: 'changed_workspace_role'; member: string; role: string }
  | { type: 'removed_workspace_member'; member: string }
  | {
      type:
        | 'revoked_api_key'
        | 'disconnected_workspace_app'
        | 'enabled_extension'
        | 'installed_extension'
        | 'disabled_extension'
        | 'removed_extension'
        | 'accepted_assertion'
        | 'rejected_assertion'
        | 'dismissed_duplicate'
        | 'archived_plan'
        | 'started_scheduled_jobs'
        | 'added_job_note'
        | 'withdrew_job_note'
        | 'stopped_job'
        | 'retried_job';
      id: string;
    }
  | { type: 'merged_records'; from: string; into: string }
  | {
      type: 'schema_change';
      outcome: 'proposed' | 'applied' | 'approved' | 'rejected' | 'failed';
      id: string;
      template?: string;
    }
  | {
      type:
        | 'automation_applied'
        | 'automation_undone'
        | 'automation_previewed'
        | 'automation_prepared'
        | 'automation_change_applied';
      name: string;
    }
  | {
      type: 'approved_job_version';
      name: string;
      version: number;
      id: string;
      goal: string;
      tools: string[];
      calls: boolean;
      messages: boolean;
      /** Pages the version may link to. Older notices have none. */
      pages?: { id: string; title: string | null }[];
      maxSends: number;
      records: string[];
    }
  | { type: 'requested_automation_access'; name: string }
  | { type: 'paused_plan' | 'resumed_plan'; id: string }
  | { type: 'decided_held_work'; id: string; action: 'run' | 'discard' }
  | { type: 'previewed_plan'; id: string; version: string }
  | { type: 'stopped_plan_jobs' | 'retried_plan_jobs'; id: string };

export type CliNoticePresentation = {
  event: CliNoticeEvent;
  undo:
    | { kind: 'irreversible' }
    | { kind: 'command' | 'pause' | 'restore_workspace' | 'if_applied'; command: string };
};
