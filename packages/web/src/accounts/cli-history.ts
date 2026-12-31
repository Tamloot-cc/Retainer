import type { I18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { CliNoticePresentation } from '@retainer/shared';
import { formatFor, isolate } from '../locales/format.js';

const eventLabels = {
  created_records: msg`Created records`,
  upserted_records: msg`Saved records`,
  updated_records: msg`Updated records`,
  remembered_facts: msg`Remembered facts`,
  linked_events: msg`Linked events`,
  created_events: msg`Created events`,
  changed_agents: msg`Changed agents`,
  changed_assignments: msg`Changed assignments`,
  changed_views: msg`Changed views`,
  changed_dashboards: msg`Changed dashboards`,
  undid_change: msg`Undid a change`,
  changed_pages: msg`Changed pages`,
  revealed_page_link: msg`Revealed a page link`,
  workspace_decision: msg`Workspace decisions`,
  workspace_agent_write: msg`Workspace agent writes`,
  workspace_agent_send: msg`Workspace agent sends`,
  renamed_workspace: msg`Renamed workspace`,
  deleted_workspace: msg`Deleted workspace`,
  changed_workspace_role: msg`Changed workspace roles`,
  removed_workspace_member: msg`Removed workspace members`,
  revoked_api_key: msg`Revoked API keys`,
  disconnected_workspace_app: msg`Disconnected workspace apps`,
  enabled_extension: msg`Enabled extension`,
  installed_extension: msg`Installed extensions`,
  disabled_extension: msg`Disabled extensions`,
  removed_extension: msg`Removed extensions`,
  accepted_assertion: msg`Accepted pending values`,
  rejected_assertion: msg`Rejected pending values`,
  dismissed_duplicate: msg`Dismissed duplicate suggestions`,
  merged_records: msg`Merged records`,
  schema_change: msg`Schema changes`,
};
const schemaOutcomes = {
  proposed: msg`Proposed schema changes`,
  applied: msg`Applied schema changes`,
  approved: msg`Approved schema changes`,
  rejected: msg`Rejected schema changes`,
  failed: msg`Failed schema changes`,
};
const undoLabels = {
  irreversible: msg`This can't be undone.`,
  pause: msg`To pause, run:`,
  restore_workspace: msg`Within 7 days, ask whoever runs Retainer for you to run:`,
  if_applied: msg`If applied after checking, run:`,
  command: msg`To undo, run:`,
};
const roles = {
  admin: msg`Admin`,
  editor: msg`Editor`,
  viewer: msg`Viewer`,
};

/** Resolve original arguments in the reader's language. Older entries retain their historical text. */
export function cliHistoryWords(
  i18n: I18n,
  item: { kind: string; detail: string; undo: string; presentation?: CliNoticePresentation | null },
) {
  if (!item.presentation) return { ...item, command: null };
  const { event, undo } = item.presentation;
  if (
    !Object.hasOwn(eventLabels, event.type) ||
    !Object.hasOwn(undoLabels, undo.kind) ||
    (event.type === 'schema_change' && !Object.hasOwn(schemaOutcomes, event.outcome))
  )
    return { ...item, command: null };
  const format = formatFor(i18n);
  let kind = i18n._(eventLabels[event.type]);
  let detail = '';
  switch (event.type) {
    case 'schema_change': {
      kind = i18n._(schemaOutcomes[event.outcome]);
      const id = isolate(event.id);
      const template = event.template && isolate(event.template);
      detail =
        event.outcome === 'failed'
          ? i18n._(msg`Schema change ${id} failed. Open the schema to see the result.`)
          : template
            ? i18n._(msg`Schema change ${id} (template ${template})`)
            : i18n._(msg`Schema change ${id}`);
      break;
    }
    case 'workspace_decision': {
      const request = isolate(`${event.method} ${event.path}`);
      detail = i18n._(msg`Request: ${request}`);
      break;
    }
    case 'workspace_agent_send': {
      const tool = isolate(event.tool);
      detail = i18n._(msg`Queued ${tool} through the workspace agent.`);
      break;
    }
    case 'renamed_workspace': {
      const before = isolate(event.before),
        after = isolate(event.after);
      detail = i18n._(msg`Renamed ${before} to ${after}`);
      break;
    }
    case 'deleted_workspace': {
      const name = isolate(event.name);
      detail = i18n._(msg`Deleted workspace ${name}`);
      break;
    }
    case 'changed_workspace_role': {
      const member = isolate(event.member);
      const role = Object.hasOwn(roles, event.role)
        ? i18n._(roles[event.role as keyof typeof roles])
        : isolate(event.role);
      detail = i18n._(msg`Changed ${member} to ${role}`);
      break;
    }
    case 'removed_workspace_member': {
      const member = isolate(event.member);
      detail = i18n._(msg`Removed ${member}`);
      break;
    }
    case 'merged_records': {
      const from = isolate(event.from),
        into = isolate(event.into);
      detail = i18n._(msg`Merged ${from} into ${into}`);
      break;
    }
    default:
      if ('id' in event) detail = isolate(event.id);
      else if ('target' in event && event.target) detail = isolate(event.target);
  }
  return {
    kind,
    detail,
    undo: i18n._(undoLabels[undo.kind]),
    command: undo.kind === 'irreversible' ? null : undo.command,
  };
}
