# Simple view

**Status** Proposed · Web app · December 20, 2026

Simple is the first level of Retainer's existing **View** control. It gives
people who run a business a place to do their daily work. Standard keeps
today's full workspace. Anyone can move between them without leaving their work.

This proposal revises the levels, default and persistence in
[Agent view §3](agent-view.md#3-the-control). It leaves the higher levels'
content, workspace permissions and agent capabilities intact.

## 1. What success looks like

Dana runs reception at a dental clinic. She opens Retainer, sees today's
appointments, checks a phone number a patient sent, finds the patient's next
visit and learns why a reminder failed. She can finish that work without
knowing how the workspace was built or asking an agent to do each step.

The clinic is our test case. Names like **Patients**, **Appointments** and
**Treatments** come from the workspace. No built-in clinic objects, inference
from English field names, new roles or separate app. Use the same routes,
records, saved views, actions and design system at every level.

Onboarding and workspace setup stay as they are. The interface copy is
English. Workspace labels and record values appear as stored, including
Hebrew, so Simple never places one inside an English sentence.

**Hide configuration. Keep responsibility visible.** If a person needs to
decide, recover from a failure or understand a consequence, give them the
information and action to do it in Simple.

## 2. Choosing a level

| Account menu → View | What it shows |
| --- | --- |
| **Simple** | Daily work, business labels, individual actions and decisions |
| **Standard** | All existing workspace tools, configuration, filters and history |
| **Developer** | Standard plus API names, identifiers, write paths and technical details |
| **Agent** | Developer plus instructions, descriptions and the Agent briefing link |

- Keep the stepped control, radio semantics and keyboard behavior. Show the
  active level under the account name when different from Standard. Fit all
  four choices on a phone, using a vertical list if needed.
- ⌘. or Ctrl+. cycles in table order and wraps to Simple. Find anything
  offers the other three levels. The Developer and Agent header badges still
  return to Standard. Simple gets no persistent page badge.
- Switching on a shared page keeps the URL, selected record, search, scroll
  position and unsaved input. Never submit, discard or retry work on switch.
  If a focused control disappears, move focus to the nearest surviving heading.
  Simple hides entry points. It never closes a page, dialog or editor that is
  already open.
- Respect existing availability and permission checks at every level. A
  read-only member stays read-only in Agent. Workspace setup, sign-in, staff
  warnings, consent, access and approval flows stay available as today.

### Default

Use the existing shell preference scope (workspace ID, actor type, actor ID
and staff distinction). Store the level locally per scope in this browser,
under a new key. Use `simple`, `off` (Standard), `developer` and `agent`.

Read a valid scoped choice before rendering workspace navigation and again
on account or workspace change. Otherwise start in Simple. Ignore the old
browser-wide `retainer:view-level:v1` key and any malformed value. This is
an intentional one-time reset on upgrade, including for people who chose
Developer or Agent. Do not migrate the old choice. Once a person selects a
level in this scope, keep it across visits. If storage fails, remember the
choice for the visit. Store no credentials or record data.

Show a dismissible first-visit hint in Simple, “Looking for more tools?
Choose Standard under Account → View”, with a direct **Switch to Standard**
action. No cross-device sync in this release.

## 3. The workspace in Simple

Example for the clinic. Counts are illustrative.

```text
Clinic Demo ▾        Home                              Sun, Dec 20
Search
                     Needs you · 2
Home           2     Update phone number? · Shiri Cohen
Chat                 From her WhatsApp message today      View message
Calendar             Current     050-123-4567
Dashboards           Suggested   052-987-6543
                     [Update number]  [Keep current]
Patients
Appointments         Possible duplicate · Noa Levi and Noa Levy
Tasks                                                     [Compare]
Treatments
                     Today                               Open calendar
Automations          09:00   Consultation · Noa Levi
Settings             11:00   Follow-up · Shiri Cohen
Dana Cohen ▾
                     Recent activity
```

### Navigation and search

- Always show workspace switching, Search, Home, the workspace's bound
  contact list (using its current business label), Settings and Account.
  Use the existing [contact binding](minimal-workspace-schema.md) to identify
  that list. Hide the Apps group and builder shortcuts. Only Agent shows the
  **Agent briefing** navigation entry. The [briefing page](agent-view.md)
  at `/briefing` still opens by direct link at every level.
- Under **Settings → Workspace → Simple view sidebar**, a workspace admin
  chooses whether Chat, Calendar, Dashboards, Pages, Automations, Record and
  each other entity and event list appear. The contact list is checked and disabled.
  Save one shared workspace selection, using stable object IDs, for all members
  and devices. Initially show all available entries. After a selection is saved,
  new objects appear in settings until the admin selects them. Skip deleted
  and unavailable entries. Use the existing order, icons and labels, with one
  flat object list. Preserve the recording control while a recording is active, processing or
  failed, and while its panel is open.
- Apply the sidebar selection to desktop and mobile navigation. Keep search,
  recents and shortcuts available for otherwise permitted destinations, including
  lists omitted from the sidebar. Keep search across all permitted records and
  activities. Omit standalone memory results and builder actions from Simple
  suggestions.
  Keep business actions such as **Add patient** for eligible users.
- A direct link to a tool Simple hides, including a bookmarked settings
  tab, opens that page as it is. The level stays Simple and nothing
  redirects. Normal permission errors still apply.

### Settings

Keep account preferences, theme, sign-out, workspace switching, people,
invitations, roles and organization access where already permitted. In
**Connections**, keep WhatsApp status, reconnection and connected app access
including revocation. Preserve the scope and consequences of each change.

Keep API keys, workspace templates, Schema, Extensions, Memory and recording
configuration in Standard and above. Filter individual sections inside mixed
tabs. Hide empty tabs. Keep access to recordings and relevant permissions
prompts. A disconnected channel should explain what stopped and who can
restore it, even when the current person cannot reconnect it.

## 4. Home

In Simple, both the sidebar Home link and the bare workspace root open the
same page regardless of the review count. Today's schedule stays in place
after the last decision. Standard retains its existing Review or Activity
landing behavior.

1. **Needs you** combines the existing Home review sources in one list.
   Use the existing category order, then account access requests. Keep the
   server order within each source and existing per-source pagination. Show
   the first page of each, with a plain **Show more** for additional items.
   No queue selector, bulk decisions or single-key accept/reject shortcuts.
2. **Today** previews the current and next calendar entries for the local
   day, using Calendar's visibility, time zone, all-day and overlap rules.
   Show up to five and link to the full day. Refresh at day rollover and on
   return to the app. If no calendar is connected, offer the existing setup
   path where available. Keep connection steps accessible even when the
   provider's configuration page is hidden. Never infer an appointment from
   a similarly named record or claim a patient confirmed from calendar
   presence alone.
3. **Recent activity** opens the existing activity feed. Preserve explicit
   activity filters, review links, item anchors and pagination on direct
   navigation. A direct decision link must reach its item even outside the
   initial preview.

Use the existing Home count sources for the badge and list. Count each
pending item once, including items beyond the preview. Keep the existing
role checks and say who can decide when only an admin can act. Show
“You're all caught up” only after all enabled sources succeed with zero
pending items. A failed source gets an inline retry. Other sections remain
usable. Distinguish stale data from an empty list.

### Write each decision as a question

| Existing item | Simple example | Action |
| --- | --- | --- |
| Proposed update | Update phone number? · Shiri Cohen | Show current value, suggestion and source. **Update number** or **Keep current**. |
| Structure change | Add a field? · Insurance provider on Patients | Show who requested it, scope and effects. Keep the full proposal and authorized decision together. |
| Possible duplicate | Possible duplicate · Noa Levi and Noa Levy | **Compare** opens the full choice of values and explains which record survives. |
| Deletion request | Delete these three records? | **Review deletion** shows everything affected before the existing confirmation. |
| Unresolved participant | Who joined this call? | **Open call** leads to the activity's participant flow. |
| Automation question | The automation's actual question | Keep the supported answers, free text and take-back behavior where available. |
| Account access | Allow this automation to use your account? | Show the requesting automation, account, requested access and existing choices. |

Write the question in English and put the field label, list label and
record title beside it, never inside the sentence. Use specific verbs where
the effect is known. Fall back to **Accept suggestion** or **Decline** when
needed. Omit unknown sources.
Keep evidence, warnings, changed values and destructive consequences visible
before a decision. Longer decisions open the existing review flow in Simple.
Never collapse a multi-step decision into an unqualified Yes.

Disable repeat submission while pending. Report the server outcome, including
a newer value winning, another person already deciding, or a conflicting
record. Keep failed items recoverable. Refresh the list, badge and affected
record together. Move focus to the next item or the section heading.

## 5. Lists, forms and profiles

| Surface | Simple | Standard adds |
| --- | --- | --- |
| Lists | Search, saved view picker, sort, open and add | The Filter and Columns controls, view authoring, grouping controls and bulk actions |
| Forms | Named fields, required inputs, relevant optional details, validation and save | Field creation and schema tools |
| Profile | Summary, details, linked records, timeline and everyday actions | Claims, detailed history, Memory and field provenance tools |

**Lists.** Keep existing [saved views](views.md), including boards and
calendars, and their configured columns, filters, groups and ordering.
Respect explicit URLs, pinned and last-used views. Show a readable summary
of filters the saved view doesn't have, such as those supplied in a link;
like Standard, a view's own filters stay out of the toolbar. **All patients**
(using the workspace label) leaves the saved view and clears temporary
filters and search. Keep quick filters out of Simple. A missing view can
be made in Standard or through Chat.

**Search within a list.** In Simple, show the saved search alongside the
active filters and give the person a separate, initially empty search box.
Require **both** searches to match. In a view saved with `implant`, typing
`Shiri` finds only records matching both terms. Clearing the box restores
the original view, including its saved search and any active filters.

- Apply the same constraint to rows, counts, groups, board lanes, calendars
  and subsequent pages. Reset pagination when the search changes. Filter
  on the server across all matches, including records beyond the first page.
- Reuse the existing query and aggregate reads. For the current list reads
  that already resolve filters in the browser, pass the saved and temporary
  terms separated by a space as `search`. Object search requires every word
  to match. Two 200-character terms plus a space fit the 500-character
  query limit. Keep the effective URL filter and sort intact.
- Keep the temporary query local to this list. Never write it to the saved
  view or mark the view as edited. Switching levels preserves the current
  results and any unsaved edits. If Standard already has an unsaved search
  override, use that as the starting constraint. Keep Standard's existing
  search editing behavior.

**Forms.** Use the same field editors and validation. Show required inputs,
summary fields, populated fields and anything with an error. Collapse other
optional inputs behind **More details**. Reveal and focus the first invalid
input on submission. Preserve explicit clearing, relationship selection and
conflict handling. Opening or saving a form must not clear hidden values.

**Profiles.** Lead with the record title and configured summary fields.
Show populated details, linked records under their business labels, linked
calendar entries where available, and the existing timeline with notes,
comments, messages and recordings as applicable. Collapse empty fields behind
**Show all details**. Keep editing, adding a note and existing contact actions
easy to find. Never fabricate a call, booking or messaging action from a
field's label. Keep the full event and calendar detail flows for those types.

Apply these rules on full pages, side panels, row menus and touch menus.
When history is hidden, still show the source needed for a disputed value
and the result of a write. Do not require Chat to enter or correct data.

## 6. Automations, dashboards and Chat

### Operating an automation

Show the name, a sentence describing the purpose when supplied, current
state, latest result and **View activity**. Use stored descriptions and
observed results. If no result exists, say “No activity yet”. Never turn
a successful run into a claim that a message was delivered.

> **Appointment reminders** · Paused after repeated failures
>
> Sends a reminder the day before a visit.
>
> The last reminder couldn't be sent. WhatsApp needs to reconnect.
>
> **Check connection** · **View activity**

- Keep existing [Automations](automations.md) attention items prominent.
  Distinguish On, Paused, Off, Blocked and failure states. Include who
  needs to act and the next supported step when known. Show affected people
  and dates where available. Keep remediation and pending decisions
  accessible. Routine technical logs, versions, plans, traces, past approval
  history, authoring and deletion belong in Standard.
- Use the allowed actions returned for that automation. Label **Pause** and
  **Resume** by component when answering and follow-up can change separately.
  Explain the effect before applying it. Preserve current confirmations,
  setup, undo, permissions and retry behavior. A requested change awaiting
  approval must still show the actual current state.
- Keep operational alerts on their existing surfaces. A failed run does
  not create a second Home item. If it prompts an existing question or
  access request, Home shows that request.

### Using and changing the workspace

Keep Calendar scheduling, dashboard browsing, date controls, drill-downs
and existing Chat conversations. Move direct configuration controls to
Standard. Keep permitted Chat starters for creating or changing things.
For example, a user can ask “Add an insurance provider field to Patients.”

Chat uses the existing [workspace capabilities](workspace-capabilities.md)
and [building flows](feature-builds.md). Retain the actual proposal, affected
scope, preview, approval and outcome. Show pending changes as pending.
Switching levels never changes the tools offered to the agent. If Chat is
unavailable, keep daily work usable and offer Standard for authorized manual
setup. If someone needs a workspace admin, say so.

A later **Ask Retainer to customize** action can open an editable draft
with the current list or dashboard in context. It must never send on open
or include patient details just to identify the page.

## 7. Implementation and delivery

Keep the change in the web app. Extend the shared View context and reuse
the current components and reads. Use explicit level checks in
`ui/view-level.ts` and `routes/developer.tsx`. Today `useDeveloper()` and
the header badge treat every value except `off` as technical. Both must
recognize **only** Developer and Agent. Derive Simple presentation from a
shared predicate. Keep display choices independent of authorization.

Resolve preferences in `main.tsx` using the existing shell scope. Update
both `ui/shell.tsx` and the Home landing logic, since each currently
selects Review when the count is positive. Share the review data, existing
decision handlers and Calendar date helpers. Reuse the existing components
for settings, forms and saved views. Use the existing workspace settings JSON for the shared Simple sidebar selection.
Provide a read endpoint and an admin-only write endpoint. No new model calls
or storage tables.

Follow [the design system](../../DESIGN.md) and
[frontend guidance](../../FRONTEND.md). Use visible actions on touch,
keyboard focus and accessible names. Write Simple's copy in English. Show
business labels and values as stored and lay out mixed Hebrew and English
text correctly. Use deterministic wording for decisions and errors.

### Implementation plan

Ship two PRs in order. The first changes the default and the page people
land on together. The second simplifies the work they open from there.
Each PR includes its tests and updates the affected user guides.

#### PR 1 — View control, navigation and Home (§§2–4)

1. Extend the level control, predicates, preference handling and shortcut
   cycle. Make Simple the default with the one-time reset. Update
   [Agent view](agent-view.md) to document the four levels and persistence.
2. Apply Simple visibility to the shell, settings, command palette, recents
   and shortcuts. Keep direct links and open editors working.
3. Change both Home entry points together. Reuse review handlers, counts
   and calendar reads for Needs you, Today and Recent activity.
4. Run the level, scope, navigation and Home checks in §8. Set existing
   tests that require advanced controls to the relevant level explicitly.
   Verify a fresh session lands on Simple Home on desktop and phone.

Other work pages keep their existing Standard presentation in Simple until
PR 2. The shared level checks must already exclude Developer and Agent facts.

#### PR 2 — Lists, profiles and daily operations (§§5–6)

1. Implement search within saved views across layouts, simplify list
   controls and forms, then apply the profile rules to pages and panels.
2. Simplify automation status, results and controls. Keep recovery,
   approvals and supported Chat starters reachable. Apply the dashboard
   and Chat visibility rules.
3. Run the data, access and search checks in §8 and the full Playwright
   walkthrough in both workspaces. Recheck the higher levels and level
   changes with unsaved work.

The sidebar selection ships as a follow-up with the API, shared preferences,
admin checklist and coverage below.

Contextual Chat drafts, richer business actions and personalized tasks can
follow separately. A separate inbox, generic task detection, new booking
or messaging workflows, a role-specific page builder,
onboarding changes and a translated interface are outside scope.

## 8. Acceptance

### Clinic walkthrough

Give a first-time receptionist a configured test workspace and these five
tasks, without navigation instructions. Use synthetic patients and test
connections. Repeat on a narrow touchscreen. Each task should be possible
in Simple without opening configuration or asking Chat for directions.

1. Find the next visit today and open the right patient's details.
2. Compare a suggested phone number with the saved one and its source,
   decide, then verify the value that actually won.
3. Find a patient with Search, then add a new patient using the required
   fields.
4. Find two possible duplicates, compare them and return without merging.
5. Explain why reminders stopped and find the correct recovery action or
   the person who can take it. Verify that answering calls is unaffected
   when only follow-up is paused.

### Sidebar selection

- A workspace admin can save a selection shared across browser sessions. A
  member cannot change it. The bound contact list, Search, Home, Settings and
  Account stay visible even when every optional item is disabled.
- Renaming an object preserves the selection. A newly created list is available
  for selection. Mobile and desktop use the same settings. Search and direct
  links open accessible destinations omitted from the sidebar.

### Automated coverage

- **Level and scope tests** cover all four levels, the shortcut cycle, badge,
  menu and palette, no stored choice, the ignored old key, corrupt or
  denied storage, changing accounts on a shared device and returning to
  another workspace. Simple never enables Developer facts. Only Agent
  shows the briefing link. Open `/briefing` directly at all four levels
  and verify the selected level stays unchanged.
- **Navigation tests** cover an empty workspace, many lists, only events,
  renamed labels, Hebrew labels, a removed object, keyboard and touch, a
  direct link to a hidden tool, browser Back and switching levels with an
  editor open.
- **Home tests** exercise each source, paging, partial failure, an empty
  day, stale calendar sync, midnight, a decision made in another session,
  a newer value winning and the last item disappearing without navigation.
- **Search tests** seed records matching only the saved term, only the
  typed term, both and neither. Verify the intersection, counts and paging
  on tables, grouped tables, boards and calendars. Clear the input, switch
  levels and reopen the view. Check the saved definition is unchanged and
  that URL filters and unsaved Standard edits survive level switches.
- **Data and access tests** exercise a saved filtered board and table,
  hidden optional values, validation, a read-only member, an admin, key
  and staff sessions, disabled Chat, a blocked automation and a change
  waiting for approval. Check the resulting data and requests.
- **Playwright** covers the clinic path on desktop and phone against real
  Postgres, plus a second workspace with unrelated object labels. Run the
  existing advanced flows explicitly in Standard, Developer and Agent.
  Verify the default independently. No test should depend on having visited
  another workspace first.
