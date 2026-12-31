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
        | 'dismissed_duplicate';
      id: string;
    }
  | { type: 'merged_records'; from: string; into: string }
  | {
      type: 'schema_change';
      outcome: 'proposed' | 'applied' | 'approved' | 'rejected' | 'failed';
      id: string;
      template?: string;
    };

export type CliNoticePresentation = {
  event: CliNoticeEvent;
  undo:
    | { kind: 'irreversible' }
    | { kind: 'command' | 'pause' | 'restore_workspace' | 'if_applied'; command: string };
};
