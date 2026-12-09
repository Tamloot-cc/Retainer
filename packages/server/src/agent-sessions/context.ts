/**
 * What varies per chat goes in its first user message, never in the system
 * prompt, so the cached prefix stays the same for every chat (agent spec
 * §3.5): who the agent works for, the workspace, its objects and today's
 * date. A later turn on a new date gets a short "Today is …" part, appended
 * to its message. Both are server-added parts: the model reads them, the
 * person never sees them.
 */

/** A date as the workspace reads it (YYYY-MM-DD and words), in its time zone or UTC. */
export function workspaceDate(now: Date, timeZone: string | undefined) {
  let zone = timeZone ?? 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    zone = 'UTC';
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const day = `${get('year')}-${get('month')}-${get('day')}`;
  const words = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(now);
  return { day, words, zone };
}

export function datePart(date: { words: string; zone: string }): string {
  return `Today is ${date.words} (${date.zone}).`;
}

const MANUAL_CUTOVER_CONTEXT =
  'This workspace starts new manual work in Jobs. Use the Jobs review flow when available. If this chat cannot prepare a Job, direct the person to Jobs in Retainer. Use the legacy routine tools for existing history and admitted work.';

export function chatContext(input: {
  ownerName: string;
  personal: boolean;
  workspaceName: string;
  objects: string[];
  eventTypes: string[];
  client?: 'web' | 'cli' | 'whatsapp' | 'task' | null;
  /** The chat pinned the routine tools (routines-in-chat spec §3.2). */
  routines?: boolean;
  jobs?: boolean;
  jobAuthoring?: boolean;
  manualWorkMovedToJobs?: boolean;
  jobBatchReview?: boolean;
  builds?: boolean;
  date: { words: string; zone: string };
}): string {
  const list = (names: string[]) => (names.length ? names.join(', ') : 'none yet');
  const routineDrafts = input.routines && !input.jobs;
  const legacyManual = input.routines && !input.manualWorkMovedToJobs;
  return [
    'Context for this chat, added by Retainer (not written by the person):',
    `- You work for ${input.ownerName || 'this workspace'}${input.personal ? ', whose personal memory is "me"' : ''}.`,
    `- Workspace: ${input.workspaceName}.`,
    `- Objects: ${list(input.objects)}. Event types: ${list(input.eventTypes)}.`,
    `- ${datePart(input.date)}`,
    ...(input.manualWorkMovedToJobs ? [`- ${MANUAL_CUTOVER_CONTEXT}`] : []),
    ...(input.jobs
      ? [
          '- Use Jobs for new one-time, scheduled, and event-triggered work. Read get_guide("jobs"), then use get_job_capabilities and prepare_job. Check the exact version with get_job_draft_status when available. A staged draft can still be checking or invalid. Only say the review is ready after validation passes.',
        ]
      : []),
    ...(input.jobAuthoring
      ? [
          '- Find shared plans with list_job_plans and read the edit base with get_job_plan_for_edit. Check draft status by draftId before any refinement. Use preview_job_plan when asked to dry-run a validated version.',
          input.client === 'cli'
            ? '- Include the returned browser review link in your reply. The person uses Retainer to approve or Start.'
            : '- Retainer renders the exact review inline for the person to approve or Start.',
        ]
      : []),
    ...(input.jobBatchReview && input.client === 'web'
      ? [
          '- For a request to run an existing Jobs record action, use list_job_record_actions and prepare_job_bulk_start to show the person the selected records and exact Start card. The plan’s review page has a Dry run button for the person to preview the pinned version.',
        ]
      : []),
    ...(input.client === 'web'
      ? [
          input.builds
            ? `- This chat can render prepared dashboards, views and customer agents${routineDrafts ? ' and routine proposals' : ''}. Read get_guide("dashboards"), get_guide("views"), get_guide("customer_agents")${routineDrafts ? ' or get_guide("routines")' : ''} before drafting one or suggesting ideas for one. Use prepare_build to show a draft, and get_build_status before refining it.${legacyManual ? ' For a request to run an existing approved manual routine now, prepare_routine_run shows a card for the person to review and run.' : ''}${legacyManual && routineDrafts ? ' For ongoing work on specific records, use prepare_enrollment if available and ask the person to press Start.' : ''}`
            : routineDrafts
              ? '- This chat is in Retainer’s web app, which can show dashboards, views and routine drafts; read get_guide("dashboards"), get_guide("views") or get_guide("routines") before drafting one or suggesting ideas for one. For checked views, use a ```retainer-view fence; for checked routines, a ```retainer-routine fence with the flow from the routines guide.'
              : '- This chat is in Retainer’s web app, which can show dashboards and views; read get_guide("dashboards") or get_guide("views") before drafting one or suggesting ideas for one. For checked views, use a ```retainer-view fence.',
        ]
      : (input.client === 'cli' || input.client === 'whatsapp') && input.builds
        ? [
            `- Read get_guide("dashboards"), get_guide("views"), get_guide("customer_agents")${routineDrafts ? ' or get_guide("routines")' : ''} before drafting or suggesting ideas. Use prepare_build to prepare a draft, present its review link or path in your reply, and use get_build_status before refining it.`,
          ]
        : []),
    ...(input.client === 'whatsapp'
      ? [
          '- Reply in plain text. Summarize drafts and give the authenticated Retainer review URL from the tool result.',
          ...(legacyManual
            ? [
                '- For a manual routine or enrollment, prepare it and give the review URL so the person can act in Retainer.',
              ]
            : []),
        ]
      : []),
  ].join('\n');
}
