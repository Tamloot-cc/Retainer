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
  agents?: boolean;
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
          '- Work that runs by itself is an agent, also on a schedule, on a record change, or over email, WhatsApp and calls. For anything new, read get_guide("agents"), create a draft, test it, and turn it on when the person asked for it to run. Give them its url.',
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
            ? '- This chat can show dashboard and view drafts. Read get_guide("dashboards") or get_guide("views") first. Use prepare_build for a review and save_view or save_dashboard for a direct save.'
            : '- This chat is in Retainer’s web app, which can show dashboards and views; read get_guide("dashboards") or get_guide("views") before drafting one or suggesting ideas for one. For checked views, use a ```retainer-view fence.',
        ]
      : (input.client === 'cli' || input.client === 'whatsapp') && input.builds
        ? [
            '- Read get_guide("dashboards") or get_guide("views") before suggesting a draft. Use prepare_build for a review and show the review link.',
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
