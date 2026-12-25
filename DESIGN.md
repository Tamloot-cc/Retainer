# Design principles

- Design each screen around the user's main task.
- Make status, exceptions and next actions easy to scan.
- Show information where it informs a decision. Avoid repeating it within
  the same context.
- Keep essential details visible and reveal secondary details on demand.
- Make the active context clear. When switching, clear stale results and
  preserve unfinished work in its original context.
- Make it clear where users are and how to return.
- Label actions with their target and consequence.
- Combine redundant steps. Keep independent decisions separate.
- If a trusted Editor can manually perform an action, they should generally
  be able to automate it within the same permissions and limits.

## Agents acting for people

[Trusting agents](docs/specs/agent-trust.md) says how these are applied.

1. **Trust the agent once.** Permission belongs to the connection. Don't ask
   again for each action.
2. **Prefer undo to asking.** If an action feels too risky to allow, first
   add undo.
3. **A yes in the conversation is enough.** A clear request is already a yes.
   The agent asks in chat only when the consequence isn't obvious from it.
4. **Keep outside effects visible and easy to stop.** Messages and calls can't
   be unsent. Tell the person at once when something starts contacting
   people, with a way to pause it.
5. **Trust comes from the person behind the agent.** Agents that talk to
   strangers or run on their own keep their narrow tools and limits.
6. **Same rule in every client, always recorded.** MCP, CLI and web chat
   behave alike, and history names the agent and the person.
7. **A new approval needs a reason from the list.** A feature ships with
   direct agent actions and undo. A gate must name the row of the
   [fixed list](docs/specs/agent-trust.md#person-the-fixed-list) it falls
   under. If none fits, there is no gate.

## Steps and disclosure

- Give similar tasks the same entry point, action order and result. Reuse
  controls when the decisions are the same.
- Skip empty forms and repeat reviews. Run checks in the background.
  Ask for input only when the answer changes what happens next.
- Let people type into optional fields directly. Use a separate switch only
  when turning the option on is a decision of its own.
- Keep the next action beside the result. Opening a detail page should be
  optional when the user can finish the task in place.
- Keep the target, access, external effects and blockers beside the action.
  Put examples, technical details and optional advice behind a short,
  descriptive control that works by touch and keyboard.
- Put no explanation under a heading or a control. If people need one, write
  a sentence or two and put it behind the info button (`hint`). If it repeats
  what the screen shows, delete it. What stays in view is short: a
  consequence, who will see the data, a blocker or a live status.
- Reserve warnings for risks the user can act on. Show routine progress
  and successful outcomes in place. Once a decision is made, lead with
  the result and the next action, with the original details still available.

## Visual hierarchy

- Give the most important information the strongest visual emphasis.
- Group related items with spacing and alignment first. Add borders or
  backgrounds only when they make the grouping clearer.
- Use consistent type styles for headings, content and metadata.
- Reserve accent colors for actions, selection and important changes.
  Pair color with text or a recognizable symbol to convey meaning.

## Continuity

- When users return to a view, restore their draft, selection, scroll
  position and focus where still applicable.
- Keep background updates from interrupting typing, taking focus or
  moving a control under the pointer.
- Make ongoing work and its outcome easy to find after navigation.
  Distinguish pending changes from confirmed results.

## Layout stability

- Preserve spatial continuity during interaction. At a given viewport size,
  controls that remain available should keep their position and hit area as
  users change state. A second click in the same place should still reach
  the same target.
- Reserve space for state indicators, optional actions and loading feedback.
  Open transient controls in free space or an overlay. Keep the surrounding
  layout anchored when tabs, toolbars or selection states change.
- When content must move, keep the initiating control in place and limit
  reflow to the region the user explicitly expanded or changed. Scroll only
  as far as needed to reveal an offscreen target.
- Check this on desktop and touch. Compare the bounding boxes of persistent
  controls and the content edge before and after each interaction.

## Buttons and actions

- Use links to navigate and buttons to act.
- Group actions by decision. Give each group at most one primary action.
  Keep independent decisions in separate groups.
- Lead with a verb. Aim for one to three words. Let the surrounding text
  name the target when it's unambiguous. Keep consent, destructive effects
  and other important consequences explicit.
- Keep frequent actions visible. As space gets tight, shorten labels first,
  use recognizable icons next, then move less frequent actions into a menu.
- Pair icons with short labels for prominent or unfamiliar actions. Use an
  icon alone only when its meaning is clear on touch screens. Use the same
  icon for the same action throughout the app.
- Give every icon-only button an accessible name and a tooltip on hover and
  keyboard focus. Use tooltips for extra context or shortcuts. Keep essential
  instructions and consequences visible.
- Put actions below explanatory text. Reserve inline actions for short
  headings, individual values and list items. Allow 12–16 px between text
  and its action group and 8 px between buttons.
- Center dropdown chevrons vertically. Leave 8–12 px between the icon
  and the trailing border, and at least 8 px between the label and icon.
  Reserve that space when long labels truncate. Mirror the inset in RTL.
- Never ship the browser's own select arrow: it sits against the border and
  ignores padding. Use the shared `SelectMenu` or `NativeSelect`, never a raw
  `<select>` (`FRONTEND.md` says when to use which).
- Keep actions in a stable order and position as their state changes.
  Show progress on the action itself and prevent duplicate submissions.
- Hide actions the user lacks permission to perform. For a temporarily
  unavailable action, explain what would make it available.
- Keep each group on one line when it fits. Adapt to the available space
  in the page, panel or dialog. If essential actions still won't fit,
  stack them deliberately at full width. Preserve readable labels and
  touch targets of at least 44 × 44 CSS pixels on touch devices.

## Keyboard navigation and shortcuts

- Make every action reachable by keyboard. Keep focus visible and move
  through controls in reading order. If a focused item disappears, move
  focus to the next relevant item.
- Give frequent actions familiar shortcuts. Use the same keys for the same
  intent across screens. Keep every action available by mouse and touch.
- Use ⌘/Ctrl+Enter to submit multiline input. Enter adds a line in forms.
  In chat, Enter also sends and Shift+Enter adds a line. Use ⌘/Ctrl+S
  to save in an active editor with an explicit Save action.
- Let Escape dismiss the innermost menu, dialog or edit first. Return
  focus to the control that opened it and respect unsaved changes.
- Show shortcuts beside menu items and in tooltips on hover and keyboard
  focus. Show the action and keys for an icon, or just the keys when the
  button already names the action. Use the platform's key labels.
- Let ? open the searchable shortcuts dialog. Show the current screen's
  shortcuts alongside workspace shortcuts. Only advertise available actions.
  Keep the same reference reachable by touch.
- Scope shortcuts to the active screen, dialog or editor. Pause single-key
  commands while typing. Respect text composition, native controls, browser
  shortcuts and assistive technology.
- Use the same validation, permissions and confirmations as the visible
  action. Avoid shortcuts that directly delete, grant access or start work
  with external consequences.

## Empty, loading and error states

- Distinguish an empty workspace, no matches and a completed queue.
  Offer a first step, a way to change the search or a simple all-clear.
- Show progress where content will appear. Only declare a list empty
  when every source that can contribute items has loaded successfully.
- If part of a page fails, keep the working sections usable. Never silently
  broaden a search or switch views when a filter fails to load.
- Keep existing content visible while refreshing the same view. If the
  refresh fails, identify what may be out of date.
- Explain what failed and how to recover where the problem occurred.
  Keep drafts and filters intact. Give one recovery action for failures
  the user experiences as one problem. Offer retry only when it's safe.
- Keep errors short: "Couldn't save. Try again." If retrying could do
  something twice, such as creating a second key, say what may have
  happened and what to check first instead.
- Use plain words. Tool names, API routes and stored states belong in
  Developer and Agent view, and server settings are named only to admins.

## Undo and destructive actions

- Prefer undo for reversible changes. Separate destructive actions from
  routine ones and label the consequence in words.
- Before an irreversible action, name the target, scope and effect.
  Use the action itself as the confirmation label. Give initial focus
  to the safe choice.

## Right-to-left and mixed-language content

- Follow the interface direction for layout and the content direction
  for user-written text. Mirror directional controls with navigation.
- Isolate names, times, dates, addresses and identifiers from surrounding
  text so they keep their order when displayed or copied.

## Record pages

- Show current state beside the name so people can understand the record
  before reading its history. Use up to three short values chosen for the
  object, in a consistent order. A task might show status, due date and
  assignee. Skip missing values. When none are available, show the next
  appointment or the last update. Keep the summary visible on phones.
- Keep record actions beside the summary when space allows, below it on
  narrow screens. Show one or two buttons directly. For larger sets, keep
  one visible and put the rest in More, separate from merge and delete.
  Preserve review before starting a Job, including a voice call.
- Give activity the most space. When there’s room, align details beside
  activity so people can read both without switching views. On narrow
  screens, open on activity and keep details one tap away. Preserve filters,
  drafts and reading position when switching between them.
- Line up the header, section titles and content along the same column edges.
  Align field values with each other. Reserve room for actions so showing
  them on hover or focus never moves the text.
- Use tabs for distinct tasks. Use a segmented control for mutually exclusive
  views. When people need to read several kinds of activity together, give
  them one chronological timeline with filters they can combine.
- Label team comments and customer conversations clearly. Show a Job’s
  call once, link it to its Job when permitted, and show distinct outcomes
  separately. Keep retries and technical logs in Job details.
- Group consecutive comments or field changes when they crowd out other
  activity. Make groups expandable and show individual results when
  filtering or searching. Link the next appointment to the full schedule.
- Keep the same opening view as records gain data. Only show counts across
  a set of tabs when each count is available, comparable and useful.
- Switch sections in place. Keep the tab row still, give it no vertical
  scroll of its own and keep direct links to specific views working.
- Size the activity panel to the available viewport. Keep tabs and filters
  visible as results scroll. Give each column one scroll area. Avoid nested
  scroll areas inside the results.
- In team discussions, align authors, timestamps and messages consistently.
  Pin a single-line composer below the thread and let it grow as people
  type. Open at the newest message. Keep the reader’s place when loading
  older messages and follow replies only while the reader is at the bottom.
- Show the source, time and a readable summary for each interaction.
  Avoid repeating the record name on every row. Offer filters that
  distinguish the actual entries. Apply them across all pages and give
  people a visible way to clear them.
- When someone can start a conversation, lead with the composer. Keep
  empty-state copy short and put secondary guidance behind help.
