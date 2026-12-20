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

**Hide configuration. Keep responsibility visible.** If a person needs to
decide, recover from a failure or understand a consequence, give them the
information and action to do it in Simple.

## 2. Choosing a level

| Account menu → View | What it shows |
| --- | --- |
| **Simple** | Daily work, business labels, individual actions and decisions |
| **Standard** | All existing workspace tools, configuration, advanced filters and history |
| **Developer** | Standard plus API names, identifiers, write paths and technical details |
| **Agent** | Developer plus instructions, descriptions and Agent briefing |

- Keep the stepped control, radio semantics and keyboard behavior. Show the
  active level under the account name when different from Standard. Fit all
  four choices on a phone, using a vertical list if needed.
- ⌘. or Ctrl+. cycles in table order and wraps to Simple. Find anything
  offers the other three levels. The Developer and Agent header badges still
  return to Standard. Simple gets no persistent page badge.
- Switching on a shared page keeps the URL, selected record, search, scroll
  position and unsaved input. Never submit, discard or retry work on switch.
  If a focused control disappears, move focus to the nearest surviving heading.
  For an open editor that cannot survive a switch, ask the user to finish or
  cancel editing first. Keep the previous level until then.
- Respect existing availability and permission checks at every level. A
  read-only member stays read-only in Agent. Workspace setup, sign-in, staff
  warnings, consent, access and approval flows stay available as today.

### Defaults and migration

Use the existing shell preference scope (workspace ID, actor type, actor ID
and staff distinction). Store the level locally per scope in this browser.
Use `simple`, `off` (Standard), `developer` and `agent`. Keep the stored
Standard value so existing preferences retain their meaning.

1. Read a valid scoped preference first. Resolve it before rendering workspace
   navigation and again on account or workspace change.
2. On upgrade, migrate a valid browser-wide `retainer:view-level:v1` choice
   **once**, to the first active scope without a saved choice. Persist that
   choice before marking migration complete. Never use the old value as a
   permanent fallback for other people on the same computer.
3. Otherwise start in Simple. Remember changes for the visit if browser
   storage fails. Ignore malformed values. Store no credentials or record data.

The old key has no owner. An existing user who never explicitly chose a
level can look identical to a new user. They will start in Simple too. Show a
dismissible first-visit hint in Simple, “Looking for more tools? Choose
Standard under Account → View”, with a direct **Switch to Standard** action.
No cross-device sync in this release.

## 3. The workspace in Simple

Example after Dana chooses which lists to show. Counts are illustrative.

```text
Clinic Demo ▾        Home                              Sun, Dec 20
Search
                     Needs you · 2
Home           2     Should we update Shiri Cohen's phone number?
Chat                 From her WhatsApp message today      View message
Calendar             Current     050-123-4567
Dashboards           Suggested   052-987-6543
                     [Update number]  [Keep current]
Patients
Appointments         Are these two entries for the same patient?
Tasks                Noa Levi and Noa Levy                [Compare]
Treatments
All lists            Today                               Open calendar
                     09:00   Consultation · Noa Levi
Automations          11:00   Follow-up · Shiri Cohen
Settings
Dana Cohen ▾         Recent activity
```

### Navigation and search

- Keep workspace switching, Search, Home, Chat, Calendar, Dashboards,
  Automations, Settings and Account where available. Keep the recording
  control when enabled, including recording, processing and failure states.
  Hide the Apps group and builder shortcuts. Agent briefing stays Agent-only.
- Show one flat list of workspace labels. Initially show the first six
  entity lists in existing sidebar order. **All lists** opens a searchable
  picker of every accessible entity and event list. Use the existing icons
  and labels, without Records and Events headings. An event still uses its
  own logging flow.
- **Edit sidebar** in the picker lets a person show or hide any list. Show
  chosen lists in workspace order, including chosen events. After the first
  edit, new lists appear in All lists until selected. Hiding the last list
  leaves All lists reachable. Store the selection by object name under the
  same local scope as View. Drop missing names after a successful schema
  load. Leave saved-view pins and Standard navigation alone.
- Apply the same visibility rules to mobile navigation, ⌘K, recents, menus,
  keyboard shortcuts and shortcut help. Keep search across all permitted
  records and activities, including lists omitted from the sidebar. Omit
  standalone memory results and builder actions from Simple suggestions.
  Keep business actions such as **Add patient** for eligible users.
- A link to a hidden tool, including a bookmarked settings tab, opens a
  short explanation with **Open in Standard** and **Back**. Preserve the
  exact destination and parameters. Offer Agent for Agent-only destinations.
  Never silently switch levels or redirect to an unrelated tab. Apply this
  same rule when switching down on a builder page. Normal permission errors
  still apply. Operational links and approval links open directly.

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
| Proposed update | Should we update Shiri's phone number? | Show current value, suggestion and source. **Update number** or **Keep current**. |
| Structure change | Add an insurance provider field to Patients? | Show who requested it, scope and effects. Keep the full proposal and authorized decision together. |
| Possible duplicate | Are these the same patient? | **Compare** opens the full choice of values and explains which record survives. |
| Deletion request | Delete these three records? | **Review deletion** shows everything affected before the existing confirmation. |
| Unresolved participant | Who joined this call? | **Open call** leads to the activity's participant flow. |
| Automation question | The automation's actual question | Keep the supported answers, free text and take-back behavior where available. |
| Account access | Allow this automation to use your account? | Show the requesting automation, account, requested access and existing choices. |

Use specific verbs where the effect is known. Fall back to the field label
and **Accept suggestion** or **Decline** when needed. Omit unknown sources.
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
| Lists | Search, saved view picker, sort, quick filters, open and add | View authoring, grouping controls, column configuration, advanced filter builder and bulk actions |
| Forms | Named fields, required inputs, relevant optional details, validation and save | Field creation and schema tools |
| Profile | Summary, details, linked records, timeline and everyday actions | Claims, detailed history, Memory and field provenance tools |

**Lists.** Keep existing [saved views](views.md), including boards and
calendars, and their configured columns, filters, groups and ordering.
Respect explicit URLs, pinned and last-used views. Show a readable summary
of active constraints, including advanced ones. **All patients** (using the
workspace label) clears the current selection and temporary filters without
editing the saved view. Offer quick filters for supported choice, yes/no and
date fields. Use the existing query semantics. Opening Simple must never
silently broaden a filtered result or overwrite a shared view.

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
for settings, forms and saved views. No new model calls, storage tables,
backend endpoints or workspace layout editor.

Follow [the design system](../../DESIGN.md) and
[frontend guidance](../../FRONTEND.md). Use visible actions on touch,
keyboard focus and accessible names. Keep business labels in their original
language, support mixed Hebrew and English text, and use existing localized
copy where available. Use deterministic wording for decisions and errors.

| Stage | Deliverable | Default |
| --- | --- | --- |
| 1 | Four-level control, scoped preferences, navigation, settings, search, links and vocabulary | Simple available by choice. Preserve today's fallback. |
| 2 | Home, reviews, lists, forms, profiles, operational automations and Chat entry points | Switch the fallback to Simple once the checks below pass. |
| Later | Contextual Chat drafts, richer business actions and personalized tasks | Independent follow-up |

During stage 1, do not persist an implicit Standard fallback as an explicit
choice. Update [Agent view](agent-view.md) and affected user guides when
the control ships. A separate inbox, generic task detection, new booking
or messaging workflows and a role-specific page builder are outside scope.

## 8. Acceptance

### Clinic walkthrough

Give a first-time receptionist a configured test workspace and these five
tasks, without navigation instructions. Use synthetic patients and test
connections. Repeat on a narrow touchscreen. Each task should be possible
in Simple without opening configuration or asking Chat for directions.

1. Find the next visit today and open the right patient's details.
2. Compare a suggested phone number with the saved one and its source,
   decide, then verify the value that actually won.
3. Find a patient from a list absent from the sidebar, show that list in
   the sidebar and add a patient using the required fields.
4. Find two possible duplicates, compare them and return without merging.
5. Explain why reminders stopped and find the correct recovery action or
   the person who can take it. Verify that answering calls is unaffected
   when only follow-up is paused.

### Automated coverage before changing the default

- **Level and scope tests** cover all four levels, the shortcut cycle, badge,
  menu and palette, old values including `off`, no stored choice, corrupt
  or denied storage, changing accounts on a shared device and returning to
  another workspace. Simple never enables Developer facts or Agent briefing.
- **Navigation tests** cover an empty workspace, many lists, only events,
  renamed labels, a removed object, hidden recents, keyboard and touch,
  direct links, browser Back and switching levels with an unsaved draft.
- **Home tests** exercise each source, paging, partial failure, an empty
  day, stale calendar sync, midnight, a decision made in another session,
  a newer value winning and the last item disappearing without navigation.
- **Data and access tests** exercise a saved filtered board and table,
  hidden optional values, validation, a read-only member, an admin, key
  and staff sessions, disabled Chat, a blocked automation and a change
  waiting for approval. Check the resulting data and requests.
- **Playwright** covers the clinic path on desktop and phone against real
  Postgres, plus a second workspace with unrelated object labels. Run the
  existing advanced flows explicitly in Standard, Developer and Agent.
  Verify the default independently. No test should depend on having visited
  another workspace first.
