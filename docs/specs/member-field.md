# Member fields

Status: **built** December 22, 2026, on the `member-field` branch.

A **member** field holds one or more people from the workspace: a task's
assignees, a deal's owner, an appointment's doctor. This spec adds it as a field type.

Order of work: this field first, then showing objects on the Calendar page,
then letting those objects block time (§12).

## 1. Why

No field can point at a member today. The base template's Task has an
**Assignee**, but it is plain text. Someone types "Dana", and Retainer does
not know who that is. So:

- nobody can open "tasks assigned to me";
- "Dana", "dana" and "Dana Levi" are three different assignees;
- agents cannot assign work reliably;
- an appointment cannot say whose time it takes.

A relation to a Person record does not solve this. People are the contacts a
business tracks. Members are the users who sign in, and only members have
calendars, roles and personal memory. Linking the two would need a mapping
that someone has to maintain.

## 2. Decisions

| Question | Decision |
| --- | --- |
| How is it modelled? | A new field type, `member`. Not a relation, and members do not become records |
| One or several? | Either, chosen when the field is created (§3.1) |
| What is stored? | User IDs, never names or emails |
| Who can be assigned? | Anyone with access to the workspace now, in any role. A viewer can be assigned but cannot edit the record, so someone else marks their work done |
| Can an invited person be assigned? | Not until they accept |
| What happens when someone leaves? | Their records keep them, shown as "Dana Levi (left)". Nothing is reassigned |
| How do you say "assigned to me"? | The value `me`, resolved for whoever is asking (§6) |
| Can agents assign? | Yes, and it takes effect at once, also over a person's choice (§5.3) |
| Can a voice agent assign? | Yes, to the members its version lists (§11.1) |
| How does someone learn they were assigned? | **Assigned to you** on Home (§8.5). Nothing is sent outside the app |
| Self-hosted installs without accounts? | They have no members, so the type is not available there (§10) |

## 3. The type

`member` joins `FIELD_TYPES` in `@retainer/shared`. In `records.data` it is a
user ID, or an array of them, keyed by the field's key like any other value.
Its history is ordinary field assertions.

| Property | Rule |
| --- | --- |
| Optional or required | Both work. Optional by default |
| Filterable | Yes, on by default |
| Sortable | Not in this version (§13). Grouping already orders by name |
| Searchable | No (§7.3) |
| Unique | No |
| Label field | No |
| Header summary field | Yes |
| Settings | `multiple`: `true` for several members. Default `false` |

An object may have several member fields, such as `owner` and `reviewer`.

Field types cannot be changed after creation, and this spec keeps that rule.
A text field does not become a member field; §9 covers existing data.

### 3.1 Several members

`multiple` is fixed when the field is created, as cardinality is for relations,
because it decides the shape of the stored value. A field with several members
follows the rules that many-to-many relations already have:

- The value is a set: duplicates are dropped, it is ordered by ID, and `[]`
  clears it. A required one needs at least one member. At most 50.
- A write replaces the whole set as one assertion. Two people changing it at
  once do not each keep their addition; the later one wins.
- The stored order is for comparing sets. Cells, record pages and responses
  show the members by name.
- Merging two records keeps the winning record's whole set. The sets are not
  combined.
- It cannot be used to group a table or make a board, because one record would
  sit in several columns and a drag would be ambiguous.

## 4. Members and their names

### 4.1 Reading current members

The API runs as `retainer_app`, which has no access to the account tables.
Add one `SECURITY DEFINER` function, `retainer_workspace_members()`:

- It takes no arguments and reads the workspace from `app.workspace_id`, so
  it cannot be asked about another workspace.
- It returns each member's user ID, name, email, picture and effective role. Members
  are people with a workspace role, plus the organization's owners and
  admins, who are admins in every workspace.
- It marks users an operator has disabled. They keep their name and cannot be
  assigned.
- It is granted to `retainer_app` only and added to the allowlist in
  `test/db/security.test.ts`.

### 4.2 People who left

A person who left is no longer returned by that function, but records still
hold their ID. A new table keeps the name to show:

`workspace_former_members (workspace_id, user_id, name, left_at)`, with the
primary key `(workspace_id, user_id)` and the usual workspace RLS.

`endLostMemberships` writes the row. It already runs in the same transaction
for every way of losing access: removal from the workspace or organization, a
lower organization role, and a workspace moving to another organization. It
reads the name before it switches to the runtime role.

If the person returns, their user ID is the same, so their old assignments are
live again. A current member always takes priority over a former row, so the
row does not need deleting. Leaving again updates it.

### 4.3 In responses

A record's field holds the ID. Names come beside it, once per response:

```json
{
  "fields": { "title": "Send contract", "assignee": "0190…a1" },
  "members": { "0190…a1": { "id": "0190…a1", "name": "Dana Levi", "status": "active" } }
}
```

`status` is `active`, `disabled` or `left`. A disabled member shows as "(no
access)" and follows the same rules as one who left. The map lists only members the response
mentions. An ID with no name in either place is shown as "Unknown member".

All of these go through one function, `memberReferences()`, for the same reason
relation labels go through `references()` (ARCHITECTURE.md §7.2, rule 3).

Names are read on each request and not copied into records, so a renamed member
is correct everywhere at once.

## 5. Writing

### 5.1 Accepted values

| Value | Meaning |
| --- | --- |
| A user ID | That member |
| An email address | The current member with that sign-in email, compared without case |
| `me` | The person this credential works for |
| `null` | No one, when the field is optional. A field with several takes `[]` |
| An array of the above | For a field with several members |

The ID is always what gets stored. Email is accepted so that an agent or an
import can assign without looking up an ID first. A name is refused, because
two members can share one.

`@retainer/shared` checks the shape. The server then resolves the member in the
write's transaction, beside `checkRelationTargets`.

### 5.2 Errors

Errors use the existing `invalid_values` response, one per field:

| Case | Message |
| --- | --- |
| A name, or an unknown ID or email | "is not a member of this workspace", with up to 20 members in `allowed`. With more members it says to search with `list_members` (§11) |
| Someone who left | "Dana Levi no longer has access to this workspace" |
| `me` without a person | "this credential does not work for a person; give a member's ID or email" |

One exception: writing back the value a record already holds is accepted, even
when that person has left. In a set this applies to each member already there.
Otherwise an agent that reads a record and saves it
again would fail on a field it did not change.

### 5.3 Who wins

**Member fields have no precedence.** Everywhere else a person's value
outranks an agent's, and the agent's different value waits for review
(ARCHITECTURE.md §2, rules 2 and 3). On a member field every actor ranks the
same: a person, an integration, an agent and a Job. The latest assertion wins,
as it already does between two writes of one precedence, and nothing waits for
review, whatever its confidence.

So an agent reassigns without a person in the loop: "give Dana's tasks to
Omer" changes them, even where Dana was assigned by hand. An assignment is a
decision about who does the work, not a fact learned from a source, and
reassigning is what people ask agents to do. History still shows who changed
it and when, and a person can change it back.

Two rules do not change:

- "Latest" is by `observed_at`. A write that cites an older event as its
  source loses to a newer assignment and returns `superseded`.
- An installation-owned field is still written only by its installation
  (rule 7).

**Other rules**

- **Merging records.** The winner rule picks one record's value: one member,
  or one whole set (§3.1).
- **Leaving during a write.** Someone can leave between the check and the
  commit. The record then holds a member who left, which is already a normal
  state. The write takes no membership lock.

## 6. "Me"

`me` in a filter means the person asking, worked out on each read. It is saved
as the word `me`, never as an ID, so one shared view called "My tasks" shows
each person their own.

```json
{ "assignee": "me", "status": { "neq": "done" } }
```

The person is the caller's `person`: the signed-in user, the person who
connected an MCP app, or the person an API key works for. It already reaches
the database as `app.user_id`.

| Reader | `me` is |
| --- | --- |
| Web app, CLI login and workspace chat | The signed-in person |
| An MCP app or a key marked "works for me" | The person it works for |
| Any other API key | Refused, `422 no_person` |
| Jobs, extensions and voice agents | Refused, `422 no_person` |
| Platform staff visiting a workspace | Refused, `422 no_person` |

It is an error and not an empty list, so an agent does not report "no tasks"
when the question could not be answered. A Job plan whose trigger or query uses
`me` is refused when the plan is checked, before it can be approved.

Email also works in a filter and is resolved to an ID. A saved view stores the
resolved ID, or `me`.

## 7. Reading

### 7.1 Filters and totals

- **Operators, one member:** `eq`, `neq`, `in` and `isNull`.
- **Operators, several:** `containsAny`, `containsAll` and `isEmpty`, as for
  many-to-many relations.
- `me` works alone or inside a list of IDs.
- **`neq`** includes records with no one assigned, as it does for `select`.
- **Totals:** the empty and not-empty counts, and `countUnique` for one member.
- **Former members** can be used in filters, which is how someone finds the
  work a person left behind.

### 7.2 Groups and boards

A field with one member groups like a `select` whose options are the members. Tables,
boards, `aggregate_records` and dashboards all use this:

- Current members come first, by name. Former members follow, only if they
  still hold matching records. "No one" is last.
- A board can show a column for every current member, so work can be dragged
  to someone who has none yet. **Hide empty groups** starts on for a member
  field, because the members include viewers and the organization's owners and
  admins, who may do no work here. Turning it off shows everyone.
- Dragging a card to another column reassigns it. Dragging to a former member
  is not allowed.
- **Add** in a column creates a record assigned to that member.
- The existing limit of 200 groups applies. Past it, groups that hold records
  come first and the response says the list was cut.

### 7.3 Search

Members' names are not in the search index. Searching "Dana" does not list
everything assigned to Dana; the filter does. Indexing names would mean
rewriting the search text of every assigned record when someone changes their
name.

### 7.4 Activity and history

Record history, the timeline and the Review inbox show names: "Noam changed
Assignee from Dana Levi to Omer Katz". Filtering a record's activity by text
matches the member's name, as it does for relation labels.

## 8. In the web app

### 8.1 Showing a member

An avatar, then the name. The avatar is the member's account picture when
they have one. Otherwise it is their initials, with the same colour function
as a Person record, keyed by user ID. A member who left has muted text
and "(left)". Names are user data, so they are isolated for mixed Hebrew and
English text like other stored values.

### 8.2 Picking a member

One picker everywhere a value is edited: table cell, record page, create form
and board.

- A search box over name and email.
- **Me** first, then everyone else by name.
- **No one** clears an optional field.
- With several members, choices are checkboxes, and cells show up to three
  avatars and then a count.
- Two members with the same name also show their emails.
- Works fully by keyboard, and as a sheet on phones, like the relation picker.

The filter picker is the same, allows several choices, and also lists former
members who still hold records on that object.

**New records in a filtered view.** A record created from a view whose filter
pins a member field to exactly one member, `me` included, starts with that
member. A task added in "My tasks" is then assigned to its creator and stays
in the view. This is the table's version of **Add** in a board column (§7.2).

### 8.3 Creating the field

**Member** appears in the list of field types, described as "Someone in this
workspace", with one choice: **Allow several members**. On an install without accounts it is
not listed.

The web app has no screen for creating fields yet, so this waits for one. Until
then an agent or the CLI proposes the field, and the web app shows the type and
whether it holds several people in the proposal and in the field's settings.

### 8.4 Removing a member

The confirmation for removing someone says how many live records are assigned
to them, with a link to each object's filtered list. It does not block removal
and does not offer bulk reassignment. An agent can reassign the records, before
the removal or after it (§5.3), since a former member still works in a filter.

### 8.5 Assigned to you

Home gets an **Assigned to you** section below **Needs you**. It lists records
someone else assigned to the reader in the last 14 days and that the reader has
not changed since: the record, the field, who assigned it and when.

It is news, not the full list of someone's work. That list is a view: the
section's header links, for each object with a member field, to the object's
list filtered to `me`. Work assigned more than 14 days ago is there.

It is separate from **Needs you**, and is not in Home's badge, because the two
differ:

| | Needs you | Assigned to you |
| --- | --- | --- |
| What it is | A decision the workspace is waiting for | News for one person |
| Who sees it | Everyone in the workspace, with the same count | Only the person assigned |
| When it goes away | When anyone decides | After 14 days, when unassigned, or when the reader changes the record |

- It is worked out from field assertions, like the other Home lists. Nothing is
  stored, so there is no read or unread state.
- It covers every member field on every object, for records that are not
  deleted and are still assigned to the reader.
- Assigning yourself does not appear. An agent assigning you does, including
  your own.
- An item leaves once the reader writes any field of the record after being
  assigned. They have picked it up. This is how a finished task leaves the
  list without Retainer knowing what "done" means on each object.
- In a field with several members, "assigned" means the reader is in the
  winning set and was not in the set before it. Adding someone else does not
  list the record again for those already on it.
- The same list is in `get_context("me")` as `assigned`, so a person's agent can
  answer "what's new for me?".

## 9. Templates and existing workspaces

- **New workspaces:** the `starter` template's Task `assignee` becomes a
  `member` field with one member. It gets a new universal ID, because it is a
  different field. Every other template extends Starter and gets it too.
- **Clinic:** the `clinic` template's Appointment gets `practitioner`, a
  `member` field with one member: who the appointment is with. It is the field
  a voice agent sets when it books (§11.1) and the one that will block time
  (§12).
- **Existing workspaces:** nothing changes automatically. Their text Assignee
  keeps working. To switch, an agent proposes a new member field, copies the
  names it can match to exactly one member, lists the rest for the person, and
  then proposes deleting the old field. The `discover_schema` guide gets this
  recipe.
- **Other templates:** no new member fields now. Deal owner is a likely next
  one, but it should come from a real workspace asking for it.
- **The clinic workspaces that exist** get `practitioner` the same way as any
  schema change: an agent proposes it.

## 10. Installs without accounts

In key mode there are no users, so there is nobody to pick. Creating a
`member` field is refused with `members_unavailable`, saying that it needs
accounts mode. The `starter` template then creates Task `assignee` as text, as
it does today, and `clinic` leaves `practitioner` out. These are the only two
places a template depends on the mode.

## 11. For agents, Jobs and extensions

| Surface | Change |
| --- | --- |
| Principle | Whatever a person can do with a member field here, their agent can do too |
| `describe_schema` | When any object has a member field, adds `members`: ID, name, email, and `you: true` on the caller's person. At most 100, with `membersTruncated` when there are more |
| Value format | "a member's ID or email, or "me"" |
| MCP reads | Always include the `members` map (§4.3), so an agent never has to repeat a bare ID to its user |
| MCP `list_members` | A new tool: current members by `search` over name and email, in pages, with `former: true` to list people who left and still hold records. It is how an agent finds someone in a workspace with more than 100 members |
| REST | `GET /v1/members?search=` with `read` scope, the same list. `members` in record responses with `include: ["memberReferences"]` |
| Guides | How to assign, and never to guess between two members with similar names: ask |
| SDK and CLI | The new type, `members()` and `retainer members`, which already exists and keeps its output |
| Jobs | `MemberId`, a string, or `MemberId[]`, in the generated types. Jobs can read, filter by and write a member ID or email. `me` is refused. The runtime gets `members()`, which turns IDs into names, emails and status, so a Job can message the person it just assigned |
| Voice agents | Can assign the members a version lists, and say a member's name (§11.1) |
| Extensions | Can read and write existing member fields through ordinary record access. Manifests cannot declare or bind one in this version |

**Emails.** Every member can already see the others' emails in Settings.
`describe_schema` and `GET /v1/members` give them to the workspace's people and
agents too. Extension credentials get IDs and names only.

### 11.1 Voice agents

A front-desk agent books an appointment with a practitioner, so a voice agent
must be able to set a member field. It can, within what its version lists.
This adds to [voice-agents.md](voice-agents.md) §8.

**Writing.** In a `create` or `update` action, a member field takes one of
three bindings:

| Source | Means | Example |
| --- | --- | --- |
| `fixed` | A member written in the version | Every appointment is with Dr. Kuperman |
| `record` | The member field of a record in scope | The appointment takes the patient's own practitioner |
| `member` | One of the members the version lists, chosen in the conversation | "With Dr. Levi or Dr. Cohen?" |

- `member` is a new source. The version lists up to 20 members. The model gets
  a handle and a name for each and nothing else about them, and passes a
  handle, as it does for a record. It cannot name anyone outside the list.
- A field with several members takes several handles, or a fixed set.
- The write takes effect during the conversation (§5.3). It does not wait for
  review, unlike a voice agent's other updates to values people set.
- `me` is refused, as in §6: no person is asking.

**Reading.** A `read` action that lists a member field returns the member's
name, so the agent can say "your appointment is with Dr. Levi". It never
returns an ID or an email.

**Publishing.** A person chooses the listed members; the builder can propose
them. The check refuses a version that lists someone who is not a current
member. If a listed member leaves later, an action that would assign them is
refused, the agent offers another member or takes a message, and
`check_voice_agent` and the agent's page show the warning.

**Times.** `find_times` still reads the account owner's calendar. With one
practitioner who is also the account owner, booking works end to end now.
Offering the free times of whichever listed member the customer chose arrives
with blocking time (§12). Until then, an agent that offers a choice of members
can assign the appointment but cannot check each member's calendar.

### 11.2 Older clients

**Older clients.** A new value in `FIELD_TYPES` can break a released client
that validates types against a fixed list. Before building, check the published
SDK, the CLI and the retained extension releases against a schema with a
`member` field. If one rejects it, fix how it treats unknown types first.

## 12. What this unlocks on the calendar

These parts were agreed on December 22, 2026 and get their own specs.

**Objects on the Calendar page.** An object with a filterable date or date-time
field can be laid over the calendar. A `calendar` setting on the object, stored
by field ID through the schema engine, says how:

- **Start**, required.
- **End** or **Duration**, optional. End has the same type as Start. Duration
  is a number field with a unit, minutes or hours. With neither, a record is a
  short marker at its start.
- **Calendar entry**, optional: the text field that holds the ID of the synced
  meeting, so one appointment is not shown twice.
- **Status values to hide**, optional, such as cancelled.

Retainer never picks these from field names. A person or an agent chooses them,
and the schema engine checks them.

**Blocking time** ([calendar-blocking.md](calendar-blocking.md)). The same setting gains **Whose time**: one fixed member, or
a `member` field on the object. The value is a user ID, the same ID
`calendars.owner_id` holds, so no mapping is needed. With several members, the
record takes the time of each. A record whose member is
empty or has left blocks nobody, and the page says so.

That spec also lets a voice agent's `find_times` read the calendar of the
member the customer chose (§11.1), in place of the account owner's.

## 13. Deferred

- **Notifications.** Email, push or WhatsApp when assigned, and read or unread
  state. These should be designed once, for assignments, comments and
  approvals together.
- **Boards grouped by a field with several members.**
- **Teams or groups** as an assignee.
- **Assigning automatically**, such as the creator or round robin. A Job can
  do this today with a member ID.
- **Access by assignment**, such as "members see only their own records".
  Every member still sees every record.
- **Sorting by member name.** It is possible, since names are read on each
  request, but grouping covers the need for now.
- **Bulk reassignment in the web app.** Agents do it (§5.3).

## 14. Delivery

One PR. The web app's field modules are typed as `Record<FieldType, …>`, so the
type cannot land without its display and picker.

1. Shared type, validation, operators and value format.
2. Migration: the function, the former members table and its RLS.
   `endLostMemberships` writes the former row.
3. Writes, filters, groups, history and references.
4. REST, MCP with `list_members`, SDK, CLI, Jobs types and `members()`, and
   guides.
5. Voice agents: the `member` source, name-only reads and the publish check,
   with voice-agents.md §8.
6. Web: display, picker, filters, board, field creation, Assigned to you,
   removal notice, and Hebrew.
7. The `starter` and `clinic` templates, and ARCHITECTURE.md §1.1, §2 (the
   member exception to rules 2 and 3), §6 and §7.2.

It is additive: no existing data is rewritten.

## 15. Acceptance

**Members and names**

- The function returns workspace members and the organization's owners and
  admins, and never anyone from another workspace.
- A disabled member keeps their name on records and cannot be assigned.
- Removing a member through each path keeps their name on assigned records.
  Adding them back makes the assignments current again.
- Renaming a member changes the name everywhere without touching records.

**Writing**

- ID, email in any case, and `me` all store the same ID.
- A name, an outsider, an invited person and a member who left are each refused
  with the message in §5.2.
- Saving a record back unchanged works after its assignee left.
- An agent's reassignment over a person's choice applies at once, with no
  pending review, also below the confidence threshold. A person can change it
  back.
- A write citing an event older than the current assignment returns
  `superseded`.
- Removing a member while assigning them ends in one of two states: the write
  is refused, or the record holds a former member whose name still shows. The
  test runs both at once.

**Several members**

- The set is normalized, `[]` clears it, and a required one refuses `[]`.
- `containsAny` with `me` finds the reader's records. Grouping by the field is
  refused with a clear message.
- Two concurrent replacements leave one complete set, never a mix.
- Merging two records keeps one record's set, not a combination.

**Assigned to you**

- Being assigned by a person or an agent lists the record for that member only.
  Assigning yourself, being unassigned and deleting the record do not.
- Adding a second member does not list the record again for the first.
- Changing any field of the record removes it from the reader's list.
- The header link opens the object's list filtered to `me`, including work
  assigned more than 14 days ago.
- `get_context("me")` returns the same list.

**Me**

- Two people open the same shared view filtered by `me` and each sees only
  their own records.
- A key that works for nobody, a Job and an extension get `no_person`, not an
  empty list.

**Reading**

- `neq` includes unassigned records.
- A member board starts with empty groups hidden. With them shown, columns
  include a member with no records, and dragging a card there assigns it.
- A record created in a table view filtered to `me` is assigned to its creator.
- A former member's column appears only while they hold matching records, and
  refuses drops.
- History, timeline, Review and dashboards show names, never IDs.

**Web, in English and Hebrew**

- Create a member field, assign someone from the table, the record page and the
  board, clear it, and filter by Me.
- The picker works by keyboard and on a phone.

**Agents**

- `list_members` finds a member by part of a name or email in a workspace with
  more than 100 members.
- A Job reads an assignee's name and email through `members()`.

**Voice agents**

- An agent with a fixed practitioner creates an appointment assigned to them
  during the call, and reads back the practitioner's name.
- With two listed members, the agent assigns the one the customer chose and
  cannot assign a third.
- A version listing someone who left fails the check. A listed member who
  leaves after publishing is refused at the action, and the warning shows.

**Without accounts**

- Creating a member field is refused, a new workspace's Task still has a
  text Assignee, and a new clinic workspace has no `practitioner`.

## 16. Prior art

**Twenty** makes members a standard object. Its Task `assignee` and Company
`accountOwner` are ordinary relations to it, and filters store a "current
workspace member" flag, the same idea as `me`. This spec takes the second part
and not the first. In Retainer, members sit in account tables that the runtime
role cannot read, and records are visible to every agent and extension in the
workspace. Making members records would need a second copy kept in step, and
would put them among the contacts in search, merges and duplicate suggestions.
