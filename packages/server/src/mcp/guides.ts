/**
 * Guides: step-by-step instructions for a task an agent does rarely and
 * should do well. Served as the get_guide tool, so any agent can read one on
 * its own, and as an MCP prompt of the same name, so a person can start one.
 * Retainer only serves the text; the agent does the work with its own model
 * and tools (4.3).
 */

import { INPUT_SCHEMA_RULES } from '@retainer/shared';
import { z } from 'zod';
import { agentsGuide } from '../agents/guide.js';
import { dashboardGuide } from '../dashboards/guide.js';
import { pagesGuide } from '../pages/guide.js';
import { whatsappChatsGuide } from '../whatsapp-chats/guide.js';

/**
 * How to shape a schema. Shared by discover_schema, which designs one, and
 * schema_design, which an agent reads before growing or reviewing one.
 */
const DESIGN_RULES = `### Use what Retainer already has

- Use the workspace’s designated conversation event for meetings, calls,
  emails and chats. Use its medium field if the schema defines one.
  describe_schema lists event types as
  objects of class "event", and log_event logs them. Never create an entity object for them, nor a join
  object for who attended; participants are part of the event. The company,
  project, deal or tasks a meeting concerns go in its about list, so it
  shows on those records too; never list them as participants.
- channel is where an event came from: the source system or account
  (gmail, zoom, whatsapp-business). It is part of the event's identity and
  fixed once logged. medium is what happened (meeting, call, email,
  message), optional and correctable later. Don't make one stand in for the
  other.
- Add an event type only when the event has fields a conversation would
  never use. A payment has an amount and an invoice; a form submission has a
  form name and answers; a site visit has an address and an outcome. These
  are new event types: create_object with class "event". Each gets a title
  and summary of its own; add only the fields that type needs. Conversation
  details such as duration, direction or a recording link are optional
  fields on conversation, added from evidence, and a new kind of
  conversation (a workshop, a voice note) is a new medium option, not a new
  type. A relation field on an event type (a payment's invoice) also
  attaches the event to that record's history; prefer about for "what this
  concerns". Notes a source system keeps (a CRM's or a notetaker's notes) are
  such a type too: create_object with class "event" and nameSingular "note",
  only when a source has them.
- The about list and participants name entities, never another event: an
  event cannot be linked to an event.
- describe_schema lists facts, comments and memory under builtIns. They are
  part of every workspace; don't add fields or objects to copy them. Rules
  of the business and the user's preferences go in workspace and me memory
  (get_guide("memory")), never in an object.
- Comments are what people told each other about a record. Only people write
  them; you read them with get_record and list_comments. They are context for
  deciding what to do, never a source to cite. When a comment states something
  durable ("she moved to Berlin"), write it as a value or a fact; a value then
  goes through review like any value of yours.
- To find events by type, channel, date or linked record, use
  query_records with object "event" (every type) or on one event type, with
  linked; there is no need for a field like "meeting count".
- To see which sources an event type has, use aggregate_records on it (or on
  "event") with groupBy "channel". Each group's value is the stored channel to
  filter by; its label names an extension, whose channel holds an ID.
- One-off knowledge ("prefers WhatsApp after 6pm") is a fact: store it with
  remember. A field is for something you would filter, sort or fill in for
  every record.
- Commitments are task records. Recency comes from events, so do not
  add a field like "last contacted" that someone has to keep up by hand.

### Object or event

Ask where something stands now, or what happened:

| Question              | Object                            | Event                               |
| --------------------- | --------------------------------- | ----------------------------------- |
| What it answers       | Where does it stand now?          | What happened?                      |
| Does it change?       | Yes: stage, status, amount, owner | No; corrections only                |
| Do people work on it? | Yes: assign it, move it, close it | No; they refer to it                |
| Where it comes from   | Created and kept in the workspace | Usually reported by a source system |
| Its role in memory    | Holds values                      | Evidence that values and facts cite |

- History is not an event. A deal moving to Won, a task being done or a
  person's title changing are field changes, and the record's history keeps
  them. Don't add an event type that duplicates them: the two copies can
  disagree.
- What happened to an entity is a value; how we learned it is the event. A
  job change sets the person's company. The conversation or source that
  reported it is the event, and the value cites it. No "job change" event type
  is needed.
- Scheduled things are objects. An appointment, a viewing or a booked demo can
  be cancelled or rescheduled, so it has a state. When it takes place, the
  conversation is the event.
- Some things need both. An invoice is an object, unpaid or paid; a payment
  from the payment system is an event about it. A contract is an object; its
  signing, from the e-signature tool, is an event about it.

### Start lean

- Adding is applied at once; renaming and removing wait for a person to
  approve. So a field left out costs little, and a field added by mistake
  costs a review. When in doubt, leave it out.
- Leave out what the data showed once or twice. A small schema that gets
  filled in beats a large one that stays empty.
- Prefer the smallest change that works: an option on an existing select
  before a new field, a field on an existing object before a new object.
- Prefer one multi_select of tags ("customer", "partner", "investor") over
  a separate type field per kind of record, and over separate objects for
  kinds of company or person that share the same fields.
- Add an object only for something with its own lifecycle (a status,
  dates, often an amount) that exists several times per person or company.

### Grow it from use

- A kind of fact you keep remembering on many records, or want to filter
  by, can become a field.
- A field whose value needs its own status, dates and history, several
  times per record, can become an object.
- A field still empty on almost every record after a few weeks is a
  candidate for removal; say so to your user with the count.

### Shape and names

- Types: select for a small closed set, with the options you saw;
  multi_select for tags; money for amounts (with currency); date or
  date_time; emails, phones and links for contact details; relation to
  link to another object, with an inverseField name for the other side.
  A relation is many_to_one (one record: a deal's company) unless a record
  can link to several at once (a deal's contacts, a person's
  organizations): then set relationCardinality "many_to_many" rather than
  creating a join object. A relation that can point at more than one
  object (a deal's customer, a company or a person) takes targetObjects
  instead of targetObject, and has no inverseField. Write a relation on its
  owning side; the inverse (isInverse) is read-only. Put these options in
  field.settings, for example {"name":"client","label":"Client","type":"relation",
  "settings":{"targetObject":"person","inverseField":"projects"}}.
  Who does the work or owns the record (an assignee, a deal's owner, an
  appointment's practitioner) is a member field: it holds workspace members,
  so "assigned to me" works. Set settings.multiple to true for several
  people; it cannot be changed later. Customers and other contacts are
  relations to person records, never members. Without accounts nobody signs
  in, so creating one is refused: use text there.
  Select choices also go in settings, for example
  "settings":{"options":[{"label":"Inquiry","value":"inquiry"}]}. Avoid json.
- For text fields that hold formatted notes, set settings.format to
  "markdown" at creation or set format on update_field. Records still take
  strings. Use "plain" to restore the default presentation.
- rollUpEvents on an entity's owning relation (update_field, applied at once,
  reversible) shows directly attached events one hop from source to target,
  never onward through a second relation. Only events roll up, not field
  values or facts. Read this history with get_context or get_timeline;
  query_records with linked returns direct attachments only. For example:
  a company sees the calls about its deals. Set it where a record belongs to
  its target, such as an appointment's patient. Leave it off where the
  relation is reassigned, such as a person's company: the events would move
  to the new company. Nothing in the schema proves a relation never changes.
- A schema change that breaks a live agent names each agent and the rule,
  trigger or record action to fix. Update its definition in the agent editor or through the agents guide
  and propose again. Check issues for paused agents before turning them on.
- Read isProtected and protectedOptions before proposing schema changes.
  Protected objects cannot be deleted; protected fields cannot be deleted
  or reshaped, and protected option values cannot be removed. Renames,
  labels and descriptions are allowed under the usual approval rules.
  Use current API names from describe_schema in tool calls. An event
  type's coreRole title and summary fields are protected too.
- Names are camelCase API names (nameSingular "deal", namePlural "deals";
  field "closeDate"); labels are what people read. Prefer a template's
  names to your own when they mean the same thing.
- Set isSearchable on text fields people will look records up by.
- The bound contact email field must be unique. Add other uniqueness or
  required-field rules only when the data and the business justify them.`;

const TEXT_TO_MEMBER = `### A text field that names colleagues

Older workspaces have a text Assignee on tasks, and others keep an owner's
name as text. A member field can replace it, when your user agrees. A field's
type cannot change, so:
1. Propose a new member field with propose_schema_change. While the text one
        !v1Decisions.test(path))
2. Read the records that have a text value with query_records, and the
   members with list_members.
3. Write the member field where the text fits exactly one member. List the
   values that fit nobody or several people for your user to decide; never
   guess.
4. Check the counts with your user, then propose deleting the text field.
   A person with admin access approves that. Saved views, dashboards and
   jobs that use the old field need the new one first.`;

const DISCOVER_SCHEMA = `# Discover the schema from the user's data

Goal: look at how your user actually works, propose a Retainer schema that
fits it, and submit it once they agree. You only change the schema here; do
not write records, events or facts.

Retainer cannot read the user's email, calendar or files. You explore them
with your own tools; Retainer stores the schema you settle on.

## 1. Read what exists

Call describe_schema and list_templates.
- New workspaces start with Calendar and shared and personal memory available. Read the
  templates for examples of fields and relations the business might need.
  Only an empty workspace can copy a template as a whole.
- initialized: false means first schema setup is still pending. If it is true, you
  are extending a schema someone already uses: propose additions only, and
  never rename or delete what is there unless the user asks. When they ask
  for a redesign, say which changes will wait for approval.
- If initialized is true and workspaceBindings.current is null, offer to bind
  the existing schema. Review workspaceBindings.requirements and identify the
  existing contact type, conversation type and compatible fields. Ask the user
  which ones to use if several fit. Show the destinations, then submit
  propose_schema_change with operations: [] and workspaceBindings for an
  admin to approve. Propose field additions only when an existing type is
  missing a required destination. Keep using the existing types to log events
  while the proposal is pending.

## 2. Find out for yourself

Do not start by asking your user. You probably know the business already,
and your own tools probably reach its data. Work it out first:
- What you already know: your instructions, your memory and earlier
  conversations. What does the business do, who are its customers, what
  does it sell, and how does a customer move from first contact to done?
- What you can reach: go through your own tools and connections. Look for
  a CRM or pipeline tool (HubSpot, Salesforce, Pipedrive, Airtable, Notion
  databases), email, calendar, file storage, spreadsheets, messaging, and
  booking, invoicing or e-commerce systems.
- Where the business already keeps its records: search file storage for
  sheets named like "clients", "leads", "pipeline", "orders" or
  "customers"; look for email sent by a CRM or booking tool; look for
  calendar events whose titles repeat.

A CRM, database or spreadsheet the business already keeps is the best
evidence: its objects, columns, pipelines and stage names are the user's own
schema. Read it first, and read its schema or settings rather than its
records when the tool lets you.

Records already in this Retainer workspace are not that evidence: they show
how someone modelled the business, not how the business works. Read them
too, then look at the sources anyway.

Confirm what the business calls its people and its interactions. Ask in one
short question if these terms or any essential business details are missing.

## 3. Sample the sources

You are reading the sources to learn the shape of the business, not to
decide what to import. Look at a source even if its contents will never be
logged: calendar titles show which meetings recur and with whom, and email
shows the words people use for stages. Which sources flow into Retainer is
a separate question, for after the schema is agreed.

Read a sample of every source you found, not everything: for example the
fields and pipelines of an existing CRM, the header row plus 20 rows of each
spreadsheet, the last 50 to 100 email threads and the last four weeks of
calendar. Note what recurs:
- Things the business tracks one by one, with their own status, dates or
  amount, and several per person or company: deals, projects, orders,
  properties, appointments, applications. These may be objects.
- Details that come up again and again about a person, company or such a
  thing: a budget, a renewal date, a source, a plan. These may be fields.
- Words for stages and states ("sent the proposal", "signed", "on hold").
  These become select options; use the values you actually saw.
- Which thing belongs to which: a deal to a company, a viewing to a
  property. These become relations.
- Spreadsheet columns and CRM export fields already in use: they are the
  user's own schema and the strongest evidence.
Count how often each one appears, so you can say what the evidence is.

Keep personal details out of your notes and your proposal; you need the
shape of the data, not its contents.

## 4. Design

Use templates as examples. Include each type and field you recommend, and
add to existing objects when they fit. If a whole template fits an empty
workspace, use apply_template to propose copying it. Otherwise propose the
individual changes that the evidence supports.

When workspace.initialized is false, use workspaceBindings.requirements from
describe_schema. Designate the contact entity and its email and phone fields,
and the conversation event and its notes field. The contact label is its
name field. All three contact fields and the notes field are optional.
Use unique emails, non-unique phones and non-unique notes text. Each contact
needs to accept a name, email or phone on its own. The event needs to accept
a title and zero participants without any business fields. If contacts have a
links field for their LinkedIn profile, bind it as the optional contact
linkedin field: Retainer Companion matches LinkedIn conversations to contacts
through it.

${DESIGN_RULES}

${TEXT_TO_MEMBER}

## 5. Propose and wait

Show the user:
- What you understood the business to be, and the sources you looked at.
- The template you chose and why, if the workspace uses templates.
- Each new object and field: name, type, options, what it links to, and the
  evidence ("a stage is mentioned in 31 of 80 threads").
- What you left out and why.
- The contact and conversation destinations, including the notes field.
- Anything that will need a person's approval in Retainer.
For initial setup, tell them before asking for their go-ahead that agreement
in chat authorizes you to submit the proposal. A workspace admin then approves
it on the workspace setup screen or in Review before you can add records.
Then stop and wait for their answer. Revise until they agree. Do not apply
anything they have not approved.

## 6. Apply

1. If the person chooses a bundled template, call apply_template with that
   template. It includes both workspace bindings.
2. For an agent-designed workspace, call propose_schema_change once with
   every approved operation, a short reason and workspaceBindings. Here is a
   complete example for a clinic. Use the business's own names and fields.
   Set the conversation summary and notes field to Markdown for reading on
   event and record pages. When AI notes are enabled, Retainer writes them to
   the notes field.
   For an entity, choose up to three summaryFields in reading order when
   they help someone see its current state, for example ["status","dueDate","assignee"]
   on a task. Use short values and single-record relations. Leave out the
   label, long notes and collections. Use update_object to revise the list
   or pass [] to clear it.
   To show an object on the Calendar page, set calendar on create_object or
   update_object. Choose a filterable date/date_time field as start, an optional
   same-type end or duration: {field, unit: "minutes" or "hours"}, optional
   entry (text holding a synced calendarEntry record ID), and optional
   hide: {field, values} (a single-select field and option values). Pass
   calendar: null to remove the mapping. Choose the fields explicitly from the workspace schema. Read the resulting display with get_calendar and objectTimeZone
   (an IANA time zone). Set calendar.blocks to {field: a member field name} or {member: a member ID or email} to include records in member availability. A date-time start needs end or duration; hidden statuses do not block. In objectItems, assignedMembers lists current assigned member IDs independently of blocks (the IDs whose time the record actually takes). An empty assignedMembers means no current member, and an omitted field means the object has no blocks setting. Pass includeLinkedObjects: true with objectTimeZone to include records whose linkedEntryId identifies a meeting in the response. Deduplicate against the meetings actually shown.

\`\`\`json
{
  "operations": [
    {"op":"create_object","object":{
      "nameSingular":"patient","namePlural":"patients","labelSingular":"Patient","labelPlural":"Patients",
      "labelField":"name","fields":[
        {"name":"name","label":"Name","type":"text"},
        {"name":"emails","label":"Email","type":"emails","isUnique":true},
        {"name":"phones","label":"Phone","type":"phones"}
      ]
    }},
    {"op":"create_object","object":{
      "class":"event","nameSingular":"consultation","namePlural":"consultations",
      "labelSingular":"Consultation","labelPlural":"Consultations",
      "fields":[{"name":"visitNotes","label":"Visit notes","type":"text","settings":{"format":"markdown"}}]
    }},
    {"op":"update_field","object":"consultation","field":"summary","format":"markdown"}
  ],
  "reason":"Set up patients and consultations for the clinic",
  "workspaceBindings":{
    "contact":{"object":"patient","emails":"emails","phones":"phones"},
    "conversation":{"object":"consultation","notes":"visitNotes"}
  }
}
\`\`\`

3. Read the response: "applied" is done, "proposed" waits for a person with
   admin access in Review, and "failed" carries a message saying what to
   fix. A pending proposal leaves setup unfinished. Use structured issues
   to fix and retry the proposal.
4. Call describe_schema to confirm, then tell the user what was applied and
   what is waiting for approval.

apply_template and propose_schema_change need the schema:write scope. If
the connection lacks it, give the user the approved proposal and tell them a
workspace admin needs to connect to apply it.

When the schema is in place, you can offer to import the records and
conversations you sampled, as a separate step.`;

const SCHEMA_DESIGN = `# Design and grow the schema

Read this before you add an object, when a field you need is missing, or
when your user asks you to review or clean up the schema. To set up a
workspace from scratch, follow the discover_schema guide instead; it uses
the same rules.

## Before you change anything

1. Call describe_schema, and list_templates: a template may already define
   what you need. In a workspace with visible types, borrow the relevant
   definitions through propose_schema_change.
2. Check that the change is needed: could an option, an existing field, a
   fact or an event hold it?
3. Make the smallest change that works, with a reason that names the
   evidence ("budget came up in 9 of the 12 deals logged this month").

## Rules

${DESIGN_RULES}

## Reviewing a schema in use

When your user asks whether the schema still fits:
- Count how often each custom field is filled in (query_records), and
  name the ones that are almost always empty.
- Look for entity objects (class "entity") used to log meetings, calls or
  emails, join objects for who attended, and fields tracking last contact
  by hand. Moving legacy entity records means logging them as events first,
  so propose it as a plan, not a single change.
- Look for event types that a conversation with a medium would cover: ones
  whose fields a conversation would also use. Never delete and re-log their
  events: that retracts what cites them and blocks their source for good.
  move_events changes their type in place, keeping IDs, identity, links and
  citations. Run it with dryRun: true (for example meeting to conversation
  with defaults { "medium": "meeting" }) and show your user what would move
  and any values the target has no field for. Moving needs a person with
  admin access, so your user runs it; once a type has no events left, its
  deletion can be proposed like any removal.
- Look for twins of template objects and for type fields that tags could
  replace.
Propose additions as usual. Renames and removals wait for a person with
admin access, so list them separately and say why each is worth it.`;

const MEMBERS = `# Assign work to members

Member fields hold the people who sign in to this workspace: a task's
assignee, a deal's owner, an appointment's practitioner. Members are not
person records; those are the contacts the business tracks.

## Find the member

describe_schema lists up to 100 members when any object has a member field,
with you: true on the person you work for. When it says membersTruncated, or
to look someone up, use list_members with part of a name or email.

If two members fit the name you were given, or one only nearly fits, ask your
user which one they mean. Never guess: assigning the wrong person tells them
the work is theirs.

## Assign

Write the field with upsert_record or upsert_records:
- { "assignee": "dana@example.com" } or the member's ID. A name is refused.
- { "assignee": "me" } for the person you work for. If your credential works
  for nobody, "me" is refused: use an ID or email.
- null for no one. A field with several members (settings.multiple) takes the
  whole list, for example ["me", "omer@example.com"], and [] clears it. To add
  someone, read the record and send everyone who should be on it.
- It applies at once, also over a choice a person made, and never waits for
  review. So change an assignment when your user asked for it or a rule of the
  business says so. The history shows who changed it.
- "superseded" means the event you cited is older than the current
  assignment. Leave out source when the assignment is a decision made now.
- Someone who left or whose access is disabled cannot be assigned. An invited
  person can be, once they accept.

## Read

Fields hold IDs. Beside the records, members gives each one's name and
status: active, disabled or left. Tell your user names, never IDs.

- Someone's work: query_records with { "assignee": "me" }, an email or an ID.
  For a field with several members, { "reviewers": { "containsAny": ["me"] } }.
- Nobody's work: { "assignee": { "isNull": true } }, or { "isEmpty": true } for
  a field with several members.
- Work per person: aggregate_records with groupBy on a field with one member.
- What is new for your user: assigned in get_context("me") lists what others
  assigned to them in the last 14 days that they have not changed since.
- search does not find a member's name in these fields; filter instead.

## Move the work of someone who left

Their records keep them. list_members with former: true lists people who left
and still hold records, and their ID works in a filter. Query their open
records, ask your user who takes them, and write the new assignee with
upsert_records.

${TEXT_TO_MEMBER}`;

const LOG_FROM_CHAT = `# Log what your user tells you

Goal: when a chat with your user (in Claude Code, Codex or any other agent)
holds something the workspace should remember, write it to Retainer, cited,
without your user having to ask. Your client may wake you after a turn with
a hint of what to log; the hint says where to look, not what to write.
Decide from the chat itself.

## What is worth logging

Log durable things about the people, companies and work the workspace
tracks: a deal moved, a renewal date, a new contact and their role, a
budget, a decision, a promise someone made, how a customer wants to be
reached. Skip the rest: your user's own code, questions to you, plans that
never left the chat, guesses, and anything already in Retainer. When unsure,
leave it out; a missed fact costs less than a wrong one.

## 1. Find the records

search or query_records for every person and company the chat names, then
get_context on each one you will write to. If what you learned is already
there with the same value, stop: there is nothing to log.

Ask your user before creating a company or a record of any object other
than person and task, and before writing to a record you matched only by a
similar name. Creating a person the chat clearly names, with an email or a
company, needs no question.

## 2. Log the source first

A request to enter a contact or project can be fulfilled with record writes
alone. A phone number on an inquiry does not establish a call or a message.
If you log your user’s chat as evidence, only the actual speakers are
participants. Put the customer and project they mentioned in about.

Where your user got it decides the source:
- They read it to you, or you read it with your own tools (an email, a
  meeting transcript, a calendar event): log that email or meeting as its
  own event with its own channel and ID, and cite it. Reading it does not
  make the chat its source.
- They told you themselves: the chat is the source. Use log_event with the
  workspace's bound conversation type, or the existing type for chats if
  the workspace has no binding. Set channel to your client ("claude-code",
  "codex", "cursor"), medium to "message" if the type defines it, and use an externalId for this turn
  (its session or conversation ID plus the turn's own ID, or the time if
  your client has none), occurredAt now, a short title, and your own
  one-paragraph summary of what your user said in this turn. Put your
  user's email in participants and the records it concerns in about.
  Each turn you log is its own event: an event's time and summary are
  fixed once logged, so logging a later turn under the same externalId
  fails as a conflict.
- It has not happened yet (a meeting invite, a scheduled call): log_event
  refuses an occurredAt in the future, and a scheduled meeting can still
  move or be cancelled, so it belongs in an object, not an event. Log what
  has happened, the invitation, as its own event when it was sent, with
  its organizer and invitees as participants and an externalId of its own:
  the calendar event's ID plus ":invite:" and the time this invitation was
  sent, so an updated invitation for a moved meeting is a new event, not a
  conflict. Then look in describe_schema for an object that holds
  scheduled things, whatever its name: one with a date and time, linked
  to people or companies, and with a field for the calendar event's ID.
  If there is one, find the meeting's record by that ID with
  query_records, and create or update it citing the invitation, so a
  moved or cancelled meeting updates the same record. Without that field
  you cannot find the record again, so if the object lacks it, or there is
  no such object, the invitation is all you log: tell your user, and offer
  to add the field or the object following get_guide("schema_design").
  Either way, log the meeting itself once it has happened, under the
  calendar event's own ID.

## 3. Write what you learned

Write values, facts and tasks in the order the server instructions give
for any conversation, each citing the event from step 2 as source. Quote
your user's own words in a fact when it helps, and give a task the due date
that was said. When saving several records in one step, use upsert_records
with a list of items and the source on each item. Check the results in order
for errors and fields waiting for approval.

When you create a person who came back from step 2 unmatched, log that
event again with the same input and the new record's ID as the
participant's recordId, so the event shows on their timeline.

## 4. Tell your user

One line: what you logged and on which records, and anything waiting for
approval or for their answer. Do not go back to the task they were on
unless they ask; they will carry on themselves.`;

const MEMORY = `# Workspace and personal memory

Goal: keep what you learn that is not about a CRM record, so the next
session, and the other agents in this workspace, start knowing it. Two
memories hold it; you name them instead of a record ID in remember,
get_context and get_timeline:

- "workspace": what the business is and how it works, shared by everyone in
  the workspace and every agent connected to it.
- "me": the person you work for: their preferences, style and goals. Only
  they and their agents can see it, and it is deleted if they leave the
  workspace. describe_schema's builtIns entry "memory" lists "me" in profiles
  only when your credential works for a person; otherwise "me" is refused.

## At the start of a session

Call get_context("workspace") and, when you have one, get_context("me").
Act on what they say without being asked: write in the person's style,
follow the business's rules.

## What goes where

| What you learned | Where it goes |
| --- | --- |
| About a customer, contact, deal or other record | That record: a value with upsert_record, or remember |
| How the business works, rules for everyone | remember("workspace", ...) |
| About the person you work for: preferences, style, goals | remember("me", ...) |
| A remark for colleagues | Nowhere: that's a comment, written by a person |
| Passwords, tokens, health or other sensitive data | Nowhere |

Examples: "We sell a 12-month plan; we never discount more than 15%" and
"Don't call clients before 10am" go in workspace. "Prefers short
follow-ups" and "Writes to Israeli clients in Hebrew" go in me.

## Rules

- Never put customer knowledge in me. Colleagues and their agents can't see
  it, and it is deleted when the person leaves. Knowledge about Acme goes on
  Acme's record, even if the person told you.
- Check before writing. Read the memory first and skip a fact that is
  already there. When what you learned changes a fact ("I prefer long emails
  now"), remember the new one with supersedes set to the old fact's ID, so
  only the new one stays current.
- Fix a misplaced fact by moving it: remember it on the right record (or
  memory) with its text unchanged and supersedes naming the old one. Omit
  source and quote; Retainer copies its evidence. To change the text too,
  correct it where it is first, then move the correction.
- A shared fact cannot be replaced by one in me, and you cannot supersede a
  fact a person wrote: remember yours separately and tell your user.
- Cite a source when you learned the fact from a conversation you logged
  with log_event, as for any fact. A fact you learned in the chat itself
  needs no source.
- You cannot delete a fact. Your user removes one in Settings → Memory.`;

export const GUIDES = {
  discover_schema: {
    title: 'Discover the schema',
    description:
      "Explore the user's own data (email, calendar, spreadsheets, an old CRM export), " +
      'propose a Retainer schema that fits it, and apply it once the user agrees.',
    text: DISCOVER_SCHEMA,
    /** What the person says when they start the guide as a prompt. */
    promptIntro: "Set up this Retainer workspace's schema from my data.",
    /** Arguments the person can pass when starting the prompt. */
    promptArgs: z.object({
      sources: z
        .string()
        .optional()
        .describe(
          'Where to start, e.g. "my Gmail and the leads spreadsheet". Without it, the agent ' +
            'looks at everything its tools can reach.',
        ),
    }),
  },
  schema_design: {
    title: 'Design and grow the schema',
    description:
      'Rules for changing a schema in use: start lean, use events, facts and tasks ' +
      'instead of new objects, and grow fields from evidence. Also how to review one.',
    text: SCHEMA_DESIGN,
    promptIntro: "Review this Retainer workspace's schema with me.",
  },
  members: {
    title: 'Assign work to members',
    description:
      'How to assign records to the people in the workspace, find what is assigned to ' +
      'someone, reassign the work of someone who left, and replace a text assignee.',
    text: MEMBERS,
    promptIntro: 'Help me assign work in Retainer.',
  },
  memory: {
    title: 'Workspace and personal memory',
    description:
      'What to remember in workspace (how the business works) and me (the person you work ' +
      'for), what belongs on a record instead, and how to correct and move facts.',
    text: MEMORY,
    promptIntro: 'Load what Retainer remembers about this workspace and about me.',
  },
  views: {
    title: 'Build and run saved views',
    promptIntro: 'Help me draft a live view of these records.',
    description:
      'Build a live table, board or calendar in chat or over MCP, suggest views worth keeping, or find and run an existing view.',
    text: [
      '# Draft a live view',
      'A definition example for save_view and prepare_build: {"object":"deal","name":"Closing this quarter","kind":"table","filter":{"closeDate":{"within":"this_quarter"}}}.',
      'A view is one object’s records that a person keeps and works through. Use a dashboard for charts and metrics, and answer a direct question in plain text.',
      'Call list_views first. Match existing views by name and description. Use query_records or aggregate_records with view: ID to run one. Tell the person about any issues before acting on its records.',
      'Use describe_schema and try the filter with query_records or aggregate_records. Use field names and stored option values. Omit columns for the default columns, or use columns: { "order": ["stage", "closeDate"] } with only the fields to show after the label.',
      'For an empty field use { "isNull": true }, including dates. Use { "or": [...] } for alternatives, for example { "or": [{ "stage": "proposal" }, { "closeDate": { "isNull": true } }] }.',
      'Apply the conditions the person asked for. For example, "deals closing this quarter" only needs the close date filter unless the person also asked for open deals.',
      'Draft settings with object, name, description (its purpose), kind (table, board or calendar), and the desired settings: filter, sort, columns, search, groupBy, groupAggregate, granularity, groupOrder, hideEmptyGroups, hiddenGroups or dateField.',
      'A table can group by a filterable select, single relation, single member or date; a board by a select, single relation or single member; a calendar needs dateField. Dates group by day, week, month (default), quarter or year. Use groupOrder default, asc or desc.',
      'Filter a member field by "me" to show each viewer their own records, as in {"assignee":"me"}, or by a member ID or email. Grouping by a member starts with empty groups hidden; set hideEmptyGroups to false to show every member.',
      'Use within for named periods such as this_quarter or rolling periods such as {last:30,unit:"day"}. For overdue use {lt:"today"}. For records untouched for 30 days use {lt:{ago:30,unit:"day"}}.',
      'For a saved view call list_views to read the exact view. Send its id and updatedAt to save_view, or target: {id, expectedUpdatedAt: updatedAt} to prepare_build. Send changed settings or the full definition. Null clears a setting. Omit visibility and position.',
      'To check settings before saving, call check_view with {draft: ...}; for a legacy web chat put the checked JSON in a retainer-view fence (for edits, name the saved view with view: ID).',
      'Suggesting: when the person asks for ideas rather than one view, suggest; do not draft yet. Call describe_schema and list_views for the object, and look at its records with aggregate_records and query_records: which fields are filled and how the records group. Answer with up to five ideas, each a short name, one line on what it lists, and why it fits, citing what you saw ("120 of 150 deals have a stage"). Skip ideas the data cannot support and near copies of existing views. Fewer is fine, even none: then say what is missing or which view already does the job. End by asking which one to draft.',
      'If a request does not say which object it means, ask one short question before drafting.',
    ].join('\n'),
  },
  dashboards: {
    title: 'Build live dashboards',
    description:
      'Build live OpenUI Lang dashboards or suggest dashboards worth building. Retainer renders the prepared preview.',
    text: dashboardGuide,
    promptIntro: 'Help me draft a live dashboard from my workspace records.',
  },
  pages: {
    title: 'Make a page',
    description:
      'Make an HTML page filled from a record, publish it, share its links and read the answers.',
    text: pagesGuide,
    promptIntro: 'Help me make a page that people can open from a link.',
  },
  whatsapp_chats: {
    title: 'Read WhatsApp chats',
    description:
      'Read the chats on the workspace’s WhatsApp numbers: who each one is with, what was said and what was sent.',
    text: whatsappChatsGuide,
    promptIntro: 'Help me read our WhatsApp chats.',
  },
  agents: {
    title: 'Build and run an agent',
    description:
      'Build an agent that works by itself over email, WhatsApp and the phone, on a schedule or when a record changes. Test it, turn it on, give it work, follow it and fix it.',
    text: agentsGuide,
    promptIntro: 'Help me build an agent that does work for us by itself.',
  },
  log_from_chat: {
    title: 'Log what your user tells you',
    description:
      'Write what a chat with your user taught you about people, companies and work ' +
      'to Retainer: what is worth keeping, which source to cite, and the order of the writes.',
    text: LOG_FROM_CHAT,
    promptIntro: 'Log to Retainer what this chat taught you about our customers and work.',
  },
} as const;

const BUILD_WORKFLOW = [
  '## Shared build workflow',
  'When the person asks for a view or dashboard, make it: check it, save it with save_view or save_dashboard, then say what you saved, where it is and that you can undo it. Everyone in the workspace sees it unless they ask for a private one. Edit and delete the same way, with the updatedAt you read. Every result has undo.id for undo_change, which also brings back a deleted one with its old link.',
  'Use prepare_build when the person wants to look first, or asked for ideas or a draft. The rest of this section is about drafts.',
  'If prepare_build is available, read this guide and inspect the current schema and relevant records. For ideas alone, stop before preparing a draft or running a dry run.',
  'Before refining a prepared draft, call get_build_status. If pending, send the complete revised draft with revisesDraftId and the same target. If kept, read the saved item and prepare an edit using its exact current revision. Check whether the request still applies if the item moved after the keep. If you cannot read the receipt or saved item, clarify before creating another copy. For an expired unkept draft, prepare it again with revisesDraftId while the ID is still known.',
  'Call prepare_build with feature, definition, and target only for an edit. Fix blocking problems and prepare again. Report preview warnings and limitations.',
  'In a Retainer web chat, a successful prepare_build result renders the preview card. Reply briefly without a draft fence. In another client, present the returned Preview in Retainer link or path with a short description and limitations.',
  'The person keeps dashboard and view drafts in Retainer.',
].join('\n');

export function guideText(name: keyof typeof GUIDES) {
  const text = GUIDES[name].text;
  return name === 'dashboards' || name === 'views' ? `${BUILD_WORKFLOW}\n\n${text}` : text;
}

export type GuideName = keyof typeof GUIDES;

/** The guides every server has. */
export const GUIDE_NAMES = Object.keys(GUIDES).filter((name) => name !== 'agents') as [
  GuideName,
  ...GuideName[],
];

/** The guides of one server: the agents guide only where the worker and model are configured. */
export const guideNames = (agents: boolean): [GuideName, ...GuideName[]] =>
  agents ? [...GUIDE_NAMES, 'agents'] : GUIDE_NAMES;
