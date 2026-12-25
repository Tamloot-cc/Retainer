/**
 * The names an assignment's own tools have (`jobs/agent-bridge.ts`). They win
 * over a capability with the same name, so publishing refuses such a name.
 */
export const JOB_AGENT_TOOL_NAMES: readonly string[] = [
  'job_history',
  'get_calendar',
  'list_members',
  'place_call',
  'send_whatsapp_template',
  'create_page_link',
  'records_get',
  'records_query',
  'records_context',
  'records_timeline',
  'events_content',
  'records_patch',
  'records_upsert',
  'records_remember',
];
