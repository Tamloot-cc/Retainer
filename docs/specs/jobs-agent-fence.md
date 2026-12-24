# Jobs: a fenced agent that does the work

Status: accepted, 2026-12-17. Runtime implemented. The consultation plan
revision and live fixture run follow workspace approval. Builds on [jobs.md](jobs.md).

## 1. Why

The consultation follow-up is about 400 lines of plan code around one model
decision. The model returns a decision, and the code books, sends and writes.
We want the agent to do the work itself: use a tool, see the result, decide what
to do next.

Two things stand in the way:

- **A job is fenced by object type only.** "May read patients" means every
  patient, and an email tool sends to any address.
- **Size limits are small.** The follow-up's playbook is 10,157 characters, the
  limit is 8,000, and the run shows only `job_code_error`.

## 2. Scope

| v1                                                        | Later                      |
| --------------------------------------------------------- | -------------------------- |
| Fence: reads, writes, recipients, calendar as busy-only   | Sending hours in the tools |
| Much larger limits, and a clear error                     | No slots                   |
| The follow-up rewritten so the agent acts (a plan edit)   | Running code online        |

The Jobs model does not change. A plan is still code, the code calls
`retainer.agent()`, and writes and sends still use slots.

## 3. How a run works

```
wake → plan code: cheap exits, pre-fetch → agent: tools ⇄ results → wait / ask / finish
                                           every call passes the fence
```

The engine already lets an agent send, book and write through slots. So this
part is an edit to the follow-up plan, with no engine change:

- Code keeps the exits that need no model, such as opted out or our own sent mail.
- Code pre-fetches what the agent will surely need: the patient's and parent's
  context, the email threads, open tasks, appointments and free times.
- One agent call gets the playbook, that data and a slot for each action: email,
  reply, book, move, save, WhatsApp notice and requested check-in, patient
  updates, facts, a reception task, appointment and preparation updates.
- A slot is used once per run, so a retried run cannot send twice. The first
  booking also keeps its fixed intent, so a job books once.

## 4. The fence

A plan declares which relations make a family in its approved grant, for example:

```ts
grantCeiling: {
  /* other grants */
  fence: {
    family: ['parent', 'children'],
    outsideContacts: [{ name: 'Example Imaging', email: 'scans@example.com' }],
  },
}
```

- **Family:** the focus record and the records those relations name. Siblings are
  not included. Use stable field keys of active, single-target relations on
  the focus object (including inverse relations). Resolve them one hop from
  the focus, never from its relatives. An unavailable focus or declared
  relation refuses the operation.
- **Their records:** any record that points at a family member, such as a task,
  appointment or conversation. This includes event participants and subjects.
  The family types are the focus type and the targets of its named family
  relations. Records of those types must be family members themselves. A
  record attached to another live customer of a family type is excluded.

The fence narrows the approved grant and never widens it. It is part of the
version approval and the job authority. Resolve the current family at every
read and action admission, for both plan code and the agent. The approval card
states it. A fenced plan needs a focus record, including when manually started
or previewed. Delivered event references and implicit agent context use the same
fence.

| What       | Rule                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------- |
| Reads      | Family and their records, plus the assignment’s own outside email events as described below                 |
| Events     | Hide group events involving another family. An approved contact participating in the assignment’s outside thread is allowed |
| Writes     | Family and their records only. A new record is linked to the family                                           |
| Never      | The plan and agent cannot create family members, change email or phone fields, family links or whom a record belongs to |
| Recipients | Email may also reach approved outside addresses. WhatsApp and calendar guests stay family only                |
| Calendar   | Free and busy times and coverage. No titles, guests or entry IDs. Only the family's own bookings can be moved |
| Calls      | Only to a family record, on a number saved on it                                                              |
| Other      | A tool or operation with no fence rule is refused                                                             |

The "Never" row matters: an agent that can edit an email address or a parent link
can widen its own fence.

**Outside email.** `outsideContacts` is optional. Give up to 20 entries with a
single-line name (1–80 characters) and one exact email address (up to 254
characters). Trim and lowercase addresses before comparison. Reject duplicates,
wildcards and domain rules. No list means family only. Each agent turn gets the
approved list directly, even when the plan omits the run context. Plan code
and agent tools cannot edit it.

Adding an address widens the grant. Removing, renaming or reordering entries
does not. The usual [version move](jobs-upgrade.md#111-live-jobs-follow-the-active-version)
and member consent rules apply. A run finishes on its own version. At the next
claim an assignment cannot take wider authority on behalf of a member who did
not approve it. The review and dry run show the names and addresses. A preview
has no sending assignment and reads only its sample record.

Start a separate thread per assignment. At dispatch the broker records the
outside recipients of a new send in the action ledger. Gmail identifies the
thread on the sending connection. Resend Inbox lists the returned message ID
under a thread on that installation. A reply claim alone grants no access.
For a matched thread, the sending assignment can read those events with the
normal event grants while the outside addresses remain approved. A matched
reply wakes that assignment without a trigger. If the assignment has ended,
the matched reply does not start work on the contact. Listing an address
grants no access to its CRM record or unrelated conversations and adds no
CRM write targets. A family write can cite a readable reply as its source.
To include a new outside recipient, start a new email.
A reply can reach only family addresses and approved outside addresses from
the original send. See [known limits](#7-known-gaps-in-v1).

**Where it is enforced.** Reads and writes: a restrictive row-level security
policy, set from the job's identity, as [ARCHITECTURE.md](../../ARCHITECTURE.md)
§7.2 requires for per-record access. It covers a query that someone forgets.
The broker resolves the allowed record IDs before the CRM transaction is
restricted, including the ID allocated for a valid new related record. The
restricted transaction also covers links, evidence, assertions, facts and
calendar entry projections. The calendar availability query itself uses
busy-only across the requested calendars so hidden entries still block time.

Recipients and calendar effects are checked before enqueue and when submitting
the action. For Resend Inbox replies, use the imported reply destination, not
the sender or a reply reference alone. For Gmail, validate the resolved To and
Cc envelope and the reply event. For a move, the provider also checks the
current guests of the meeting before changing it. The calendar organizer is
the acting account. Calendar entry data for the family's own bookings remains
available through the ordinary granted record reads. Other tools without a
specific fence rule are refused.

Guestless appointments may also be moved when the approved fence names an
active text field on the appointment object as `calendarEntryField` (its
workspace field ID). Its active assertion must contain the Retainer calendar
entry ID and originate from staff or a reception conversation whose successful
calendar creation returned that ID. Job-authored references cannot confer
authority. The appointment must belong exclusively to the family, and
conflicting trusted references or participant/subject attachments exclude
the guestless path. This grants the calendar move only, with the same
account and live guest checks. Adding or replacing the field requires
approval as a wider grant.

A refusal tells the agent what rule it hit, without naming the hidden record, so
it can adapt.

## 5. Limits

| Limit                                     | Today                  | v1                 |
| ----------------------------------------- | ---------------------- | ------------------ |
| Playbook (`job-agent.ts`)                 | 8,000 characters       | 200,000 characters |
| Plan source                               | 64 KiB                 | 512 KiB            |
| Compiled plan                             | 128 KiB                | 640 KiB            |
| Saving a plan (`api/routes/jobs.ts`)      | 256 KiB                | 2 MiB              |
| One call from plan code to the server     | 70 KB body, 1 MiB pipe | 2 MiB payload          |
| Runner invocation and compile result     | 512 KiB / 256 KiB      | 2 MiB                  |
| Context passed to the agent               | 64 KiB                 | 512 KiB            |

`job-agent.ts` is in `packages/shared/src/`, `api/` in `packages/server/src/`.

**Clear error.** The runner previously dropped the error's code and message and reported
`job_code_error` (`packages/runner/src/job.ts`). Preserve the code and bounded
message in the run log, so a run says,
for example, that the playbook is too long. A fixed limit that can be checked when
the plan is saved is checked then.

## 6. Done when

1. A job for one patient cannot read, find or count another patient's record,
   task, appointment or conversation, by any read.
2. A write outside the family, or to contact details or family links, is refused.
3. A send or reply to an unlisted address outside the family is refused.
   An invitation to any outside contact is refused.
4. A calendar read shows no titles.
5. A plan with no `fence` behaves as before.
6. A 200,000-character Hebrew playbook saves and runs.
7. An oversized request fails with an error that names the limit.
8. The rewritten follow-up passes a live test with fictional patients: summary,
   reply, booking, move and confirmation. This is a workspace plan revision
   using the deployed runtime. It follows the normal plan approval flow.

## 7. Known gaps in v1

Two limits affect outside email ([issue #506](https://github.com/Tamloot-cc/Retainer/issues/506)).

- Resend Inbox may deliver a send without returning confirmation. Without
  the message ID, Retainer cannot match the reply to its sending assignment.
  Work on the contact may read the reply or wake on it instead.
- If a reply also reaches a second connected Gmail mailbox, that copy can
  trigger work on the contact. If the copy arrives first, that work may
  also read the reply before the sending mailbox imports it.

Other limits

- Sending hours are only in the playbook.
- The agent can still say something wrong to the right person, and a hostile
  email can still influence it. The fence still limits recipients to family and approved outside email contacts.
- A parent's email about another child, attached only to the parent, is readable.
  The fence uses the CRM relations and participant matches, and cannot infer
  additional customers from free text.
- A new thread from a parent does not wake the child's job, as today.
- In the Clinic Demo, `parent` holds one person, so a second parent is outside the
  family.
