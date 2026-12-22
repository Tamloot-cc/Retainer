# Member fields

Status: **proposed** December 22, 2026. Not built.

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
| Who can be assigned? | Anyone with access to the workspace now, in any role, including viewers |
| Can an invited person be assigned? | Not until they accept |
| What happens when someone leaves? | Their records keep them, shown as "Dana Levi (left)". Nothing is reassigned |
| How do you say "assigned to me"? | The value `me`, resolved for whoever is asking (§6) |
| Can agents assign? | Yes, under the normal write rules (§5.3) |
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
| Sortable | No. IDs have no useful order, and names can change |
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
- It cannot be used to group a table or make a board, because one record would
  sit in several columns and a drag would be ambiguous.

## 4. Members and their names

### 4.1 Reading current members

The API runs as `retainer_app`, which has no access to the account tables.
Add one `SECURITY DEFINER` function, `retainer_workspace_members()`:

- It takes no arguments and reads the workspace from `app.workspace_id`, so
  it cannot be asked about another workspace.
- It returns each member's user ID, name, email and effective role. Members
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
| A name, or an unknown ID or email | "is not a member of this workspace", with up to 20 members in `allowed` |
| Someone who left | "Dana Levi no longer has access to this workspace" |
| `me` without a person | "this credential does not work for a person; give a member's ID or email" |

One exception: writing back the value a record already holds is accepted, even
when that person has left. In a set this applies to each member already there.
Otherwise an agent that reads a record and saves it
again would fail on a field it did not change.

### 5.3 Rules that stay the same

- **Precedence.** A value a person set outranks an agent's. If Dana assigned
  the task by hand, an agent's reassignment waits for review.
- **Merging records.** The normal winner rule picks one member.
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
- A board shows a column for every current member, so work can be dragged to
  someone who has none yet. **Hide empty groups** works as it does for select.
- Dragging a card to another column reassigns it. Dragging to a former member
  is not allowed.
- **Add** in a column creates a record assigned to that member.
- The existing limit of 200 groups applies.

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

An avatar with initials, then the name. The avatar uses the same colour
function as a Person record, keyed by user ID. A member who left has muted text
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

### 8.3 Creating the field

**Member** appears in the list of field types, described as "Someone in this
workspace", with one choice: **Allow several members**. On an install without accounts it is
not listed.

### 8.4 Removing a member

The confirmation for removing someone says how many live records are assigned
to them, with a link to each object's filtered list. It does not block removal
and does not offer bulk reassignment.

### 8.5 Assigned to you

Home gets an **Assigned to you** section below **Needs you**. It lists records
someone else assigned to the reader in the last 14 days: the record, the field,
who assigned it and when.

It is separate from **Needs you**, and is not in Home's badge, because the two
differ:

| | Needs you | Assigned to you |
| --- | --- | --- |
| What it is | A decision the workspace is waiting for | News for one person |
| Who sees it | Everyone in the workspace, with the same count | Only the person assigned |
| When it goes away | When anyone decides | After 14 days, or when unassigned |

- It is worked out from field assertions, like the other Home lists. Nothing is
  stored, so there is no read or unread state.
- It covers every member field on every object, for records that are not
  deleted and are still assigned to the reader.
- Assigning yourself does not appear. An agent assigning you does, including
  your own.
- In a field with several members, adding someone else does not list the record
  again for those already on it.
- The same list is in `get_context("me")` as `assigned`, so a person's agent can
  answer "what's new for me?".

## 9. Templates and existing workspaces

- **New workspaces:** the base template's Task `assignee` becomes a `member`
  field with one member. It gets a new universal ID, because it is a different field.
- **Existing workspaces:** nothing changes automatically. Their text Assignee
  keeps working. To switch, an agent proposes a new member field, copies the
  names it can match to exactly one member, lists the rest for the person, and
  then proposes deleting the old field. The `discover_schema` guide gets this
  recipe.
- **Other templates:** no new member fields now. Deal owner is a likely next
  one, but it should come from a real workspace asking for it.

## 10. Installs without accounts

In key mode there are no users, so there is nobody to pick. Creating a
`member` field is refused with `members_unavailable`, saying that it needs
accounts mode. The base template then creates Task `assignee` as text, as it
does today. That is the only place a template depends on the mode.

## 11. For agents, Jobs and extensions

| Surface | Change |
| --- | --- |
| Principle | Whatever a person can do with a member field here, their agent can do too |
| `describe_schema` | When any object has a member field, adds `members`: ID, name, email, and `you: true` on the caller's person. At most 100, with `membersTruncated` when there are more |
| Value format | "a member's ID or email, or "me"" |
| MCP reads | Always include the `members` map (§4.3), so an agent never has to repeat a bare ID to its user |
| REST | `GET /v1/members?search=` with `read` scope. `members` in record responses with `include: ["memberReferences"]` |
| Guides | How to assign, and never to guess between two members with similar names: ask |
| SDK and CLI | The new type, `members()` and `retainer members`, which already exists and keeps its output |
| Jobs | `MemberId`, a string, or `MemberId[]`, in the generated types. Jobs can read, filter by and write a member ID or email. `me` is refused |
| Voice agents | Cannot read or write member fields, as with relations and files. A caller should not reach staff details through a record |
| Extensions | Can read and write existing member fields through ordinary record access. Manifests cannot declare or bind one in this version |

**Emails.** Every member can already see the others' emails in Settings.
`describe_schema` and `GET /v1/members` give them to the workspace's people and
agents too. Extension credentials get IDs and names only.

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

**Blocking time.** The same setting gains **Whose time**: one fixed member, or
a `member` field on the object. The value is a user ID, the same ID
`calendars.owner_id` holds, so no mapping is needed. With several members, the
record takes the time of each. A record whose member is
empty or has left blocks nobody, and the page says so.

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
- **Sorting by member name.**

## 14. Delivery

One PR. The web app's field modules are typed as `Record<FieldType, …>`, so the
type cannot land without its display and picker.

1. Shared type, validation, operators and value format.
2. Migration: the function, the former members table and its RLS.
   `endLostMemberships` writes the former row.
3. Writes, filters, groups, history and references.
4. REST, MCP, SDK, CLI, Jobs types and guides.
5. Web: display, picker, filters, board, field creation, Assigned to you,
   removal notice, and Hebrew.
6. Base template, and ARCHITECTURE.md §1.1, §6 and §7.2.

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
- An agent's reassignment over a person's choice becomes a pending review.
- Removing a member while assigning them ends in one of two states: the write
  is refused, or the record holds a former member whose name still shows. The
  test runs both at once.

**Several members**

- The set is normalized, `[]` clears it, and a required one refuses `[]`.
- `containsAny` with `me` finds the reader's records. Grouping by the field is
  refused with a clear message.
- Two concurrent replacements leave one complete set, never a mix.

**Assigned to you**

- Being assigned by a person or an agent lists the record for that member only.
  Assigning yourself, being unassigned and deleting the record do not.
- Adding a second member does not list the record again for the first.
- `get_context("me")` returns the same list.

**Me**

- Two people open the same shared view filtered by `me` and each sees only
  their own records.
- A key that works for nobody, a Job and an extension get `no_person`, not an
  empty list.

**Reading**

- `neq` includes unassigned records.
- Board columns include a member with no records. Dragging a card there assigns
  it.
- A former member's column appears only while they hold matching records, and
  refuses drops.
- History, timeline, Review and dashboards show names, never IDs.

**Web, in English and Hebrew**

- Create a member field, assign someone from the table, the record page and the
  board, clear it, and filter by Me.
- The picker works by keyboard and on a phone.

**Without accounts**

- Creating a member field is refused, and a new workspace's Task still has a
  text Assignee.

## 16. Prior art

**Twenty** makes members a standard object. Its Task `assignee` and Company
`accountOwner` are ordinary relations to it, and filters store a "current
workspace member" flag, the same idea as `me`. This spec takes the second part
and not the first. In Retainer, members sit in account tables that the runtime
role cannot read, and records are visible to every agent and extension in the
workspace. Making members records would need a second copy kept in step, and
would put them among the contacts in search, merges and duplicate suggestions.
