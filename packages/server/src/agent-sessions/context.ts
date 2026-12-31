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

export function chatContext(input: {
  ownerName: string;
  personal: boolean;
  workspaceName: string;
  objects: string[];
  eventTypes: string[];
  client?: 'web' | 'cli' | 'whatsapp' | 'task' | null;
  jobs?: boolean;
  agents?: boolean;
  jobAuthoring?: boolean;
  automations?: boolean;
  jobBatchReview?: boolean;
  builds?: boolean;
  pages?: boolean;
  reactions?: boolean;
  date: { words: string; zone: string };
}): string {
  const list = (names: string[]) => (names.length ? names.join(', ') : 'none yet');
  return [
    'Context for this chat, added by Retainer (not written by the person):',
    `- You work for ${input.ownerName || 'this workspace'}${input.personal ? ', whose personal memory is "me"' : ''}.`,
    `- Workspace: ${input.workspaceName}.`,
    `- Objects: ${list(input.objects)}. Event types: ${list(input.eventTypes)}.`,
    `- ${datePart(input.date)}`,
    ...(input.agents
      ? [
          '- Work that runs by itself is an agent, also on a schedule, on a record change, or over email, WhatsApp and calls. For anything new, read get_guide("agents"), create a draft, test it, and turn it on when the person asked for it to run. Give them its url. Use the automation tools below only for automations that exist already.',
        ]
      : []),
    ...(input.automations
      ? [
          '- For automation authoring, read get_guide("automations"). Use get_automation_capabilities and prepare_automation. Find saved setups with list_automations and check their progress with get_automation_status. For pause, resume and retirement, use request_automation_change when available and report applied changes in a sentence, with undo. What you prepare goes live by itself after its checks when the person trusts this chat, as describe_schema says. Read the status once to report it: goingLive needs nothing from anyone. Point to a decision only when the result has needsDecision. Include a short note explaining changes.',
        ]
      : input.jobs
        ? [
            '- Use get_job_capabilities and prepare_job for new work. Use get_job_draft_status to check validation before offering a review.',
          ]
        : []),
    ...(input.jobAuthoring
      ? [
          input.automations
            ? '- Resume from the saved request ID and exact revision. Use preview_automation for previews.'
            : '- Find plans with list_job_plans and open the edit base with get_job_plan_for_edit.',
          input.client === 'cli'
            ? '- Relay what is live, or the needsDecision link when there is one, in a sentence.'
            : '- Retainer shows what went live with Pause and Undo, or a decision card when the result has needsDecision.',
        ]
      : []),
    ...(input.automations
      ? [
          '- To run an existing Jobs record action, find the plan with list_job_record_actions and use prepare_automation with intent start, the approved version and exact record IDs. Report the applied result.',
        ]
      : input.jobBatchReview && input.client === 'web'
        ? [
            '- For a request to run an existing Jobs record action, use list_job_record_actions and prepare_job_bulk_start to show the person the selected records and exact Start card. The plan’s review page has a Dry run button for the person to preview the pinned version.',
          ]
        : []),
    ...(input.pages
      ? [
          '- To make or change a page for people outside the workspace, read get_guide("pages") first. Save, publish and share when the person asks, without waiting for approval, and say what visitors see now. You cannot upload files here: use inline SVG or data URLs.',
        ]
      : []),
    ...(input.client === 'web'
      ? [
          input.builds
            ? `- This chat can render prepared dashboards, views and voice agents. Read get_guide("dashboards"), get_guide("views"), get_guide("voice_agents") before drafting one or suggesting ideas for one. ${input.automations ? 'Save a dashboard or view the person asked for with save_dashboard or save_view, use prepare_build when they want to look first, and prepare_automation for Voice or Jobs.' : 'Use prepare_build to prepare a draft.'}`
            : '- This chat is in Retainer’s web app, which can show dashboards and views; read get_guide("dashboards") or get_guide("views") before drafting one or suggesting ideas for one. For checked views, use a ```retainer-view fence.',
        ]
      : (input.client === 'cli' || input.client === 'whatsapp') && input.builds
        ? [
            `- Read get_guide("dashboards"), get_guide("views"), get_guide("voice_agents") before drafting or suggesting ideas. Present the review link if one is returned. ${input.automations ? 'Use prepare_automation for Voice or Jobs, save_dashboard or save_view for one the person asked for, and prepare_build when they want to look first.' : 'Use prepare_build to prepare a draft.'}`,
          ]
        : []),
    ...(input.client === 'whatsapp'
      ? [
          '- Reply in plain text. Summarize drafts and give the authenticated Retainer review URL from the tool result.',
        ]
      : []),
    ...(input.reactions
      ? [
          '- Use react_to_message now and then, where a person would: 👍 for a request you are starting that takes a while, ❤️ or 🎉 for good news. When a reaction says it all, such as for a "thanks", react and end without text. A question, or a request you carried out, always gets a written answer too.',
        ]
      : []),
  ].join('\n');
}
