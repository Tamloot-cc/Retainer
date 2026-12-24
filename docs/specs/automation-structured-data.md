# Automations: data, not sentences

**Status** · Proposed, 2026-12-19. Picks up the server work that
[A lighter automation journey](automation-journey.md) and the two
redesigns (#438, #443) left out. It changes no rule in that spec.

## The decision

The redesigned screens are right, but some of them get there by guessing.
The server sends finished English sentences, and the web app picks them
apart with text matching to decide what to show. Three problems follow:

- **It breaks quietly.** Reword a server sentence and a screen shows the
  wrong thing, or falls back to raw text. No test fails.
- **It can't be translated.** A screen built from parsed English can't be
  shown in Hebrew. The Automations list is already bilingual; the plan page
  isn't.
- **Every client guesses again.** The CLI, MCP and external agents get the
  same sentences and the same guesswork.

So:

- **The server sends data with a kind**, and each client writes its own
  words. Each item keeps an English `text`, for agents and for kinds a
  client doesn't know yet. A screen never reads meaning from `text`.
- **The server says what the caller may do.** Each action the screens
  offer comes with a yes or no, worked out by the same code that enforces
  it. Screens show buttons from that answer and never rebuild the rule.
- **Actions carry their details**, so a run can say "Booked Sun 10:00"
  instead of "Booked a calendar entry".

No users means no compatibility shims: the old string fields are replaced,
not kept beside the new ones.

## 1. Access as items

`JobPlanVersion.access` and `JobDetail.access` (today `string[]`, written by
`jobAccess` in `job-runtime/review.ts`) become `access: AccessItem[]`:

| `kind`              | Data                                                         |
| ------------------- | ------------------------------------------------------------ |
| `records`           | `objectTypeId`, `object`, `actions`: read, search, create, update, remember |
| `tool`              | `registrationId`, `operation`, `label`, `role` (below)       |
| `call`              | `agentId`, `agentName`, `numberId`, `number`; names are null once removed |
| `whatsapp_sender`   | `numberId`, `number`, `agentName`                            |
| `whatsapp_template` | `templateId`, `name`, `language`, `body`, `header`, `footer`, `buttons` |
| `fence`             | the recipient family restriction, as the grant holds it      |
| `calendar_read`     | the calendars it may read                                    |
| `model`             | none                                                         |

Every item also has `text`, today's sentence.

**Tool roles.** The server already knows its first-party tools by
registration and operation (`toolPermission` in `review.ts`). It sends that
as `role`: `calendar_book`, `calendar_move`, `calendar_cancel`,
`email_send`, or null for any other tool. The web drops its name
matching (`/calendar/i`, `/create/i`, `/update|move/i`, `gmail_send_email`
in `plain.ts`). Another extension's tool named "calendar" is then just a
tool, and cancelling an event reads as cancelling, not as "uses the
calendar".

The grant ceiling (`JobGrantCeiling.tools`) gets the same `role`, so
screens that start from the grant don't need the access list to know it.

## 2. New power as codes

`JobDraftReview.newPower` (today `string[]`, from `jobPowerChanges` in
`jobs/power.ts` plus two lines in `jobs/service.ts`) becomes
`{ code, before?, after?, text }[]`. One code per branch:

`records`, `tools`, `model`, `calendar`, `calls`, `whatsapp`,
`acting_member`, `fence`, `record_action`, `action_kinds`, `input`,
`stop_rule`, `send_gap`, `limit`, `consent_again`, `start_rule`.

`limit` carries `key` (`maxRuns`, `maxDays`, `maxSends`, `runSeconds`)
with `before` and `after` numbers. That's today's dynamic sentence, which
the web's map never matches. `addsJobPower` stays a length check. The web
replaces its 15-sentence map (`powerWords` in `plain.ts`) with one entry
per code, in English and Hebrew.

`JobDraftReview.changes` is unused by the web, which works out version
changes itself. Remove it.

## 3. Phone agent data

**What it can change.** `CustomerDisclosure.change` (written by
`disclosure()` in `voice-agents/definition.ts` as "create: Field, Field")
becomes items:

- `{ kind: 'create' | 'update', objectTypeId, object, fields: { id, label }[] }`
- `{ kind: 'tool', registrationId, operation, label, role }`
- `{ kind: 'whatsapp_confirmation', templateId, name }`

`match` and `hear` become items the same way: the match fields as
`{ objectTypeId, fieldId, label }`, and what the agent hears as a kind per
source (history, a tool's output, calendar times). The web's
`changeText` rewriting in `voice-agents/preview.tsx` goes away.

**Impact.** `VoicePublicationReview.outbound` is counted from the data, not
by splitting the server's own sentence on commas (`voice-agents/service.ts`).

## 4. Blockers with codes

Screens show these reasons as they are today, but each one gains a `code`
so a client can word it and a test can assert it:

- `JobDraftReview.publisherBlocker` becomes `{ code, text }`.
- `VoicePublicationReview.blocker` becomes `{ code, text }`. It is the
  message of whichever 422 the review threw; the code is the error's
  existing code.

Text written by people or agents stays as written, since it's in the
writer's language: a job's `outcome`, `timer.reason`, run log lines, a
question, operator pause reasons. Plan validation problems and dry-run
problems are for whoever writes the plan, mostly an agent, so they also
stay as text.

## 5. What the caller may do

### Phone agent decisions

`VoicePublicationReview` replaces `canPublish` and `canDecideAccess` with:

```ts
actions: {
  publish: Allowed;   // Turn on, or Apply changes
  request: Allowed;   // Ask the missing owners for access
  allow: Allowed;     // The caller is a missing owner who was asked
  decline: Allowed;
  review: Allowed;    // An automation request is open: decide there
};
type Allowed = { ok: true } | { ok: false; code: string };
```

The server works each one out with the same checks it enforces:
`requireDecision`, `canReadProposal`, `commitPublication`,
`requestAccessInTransaction` and `decideAccess`. One function computes
them all, and the routes call it to refuse. Today they differ:

- `canPublish` ignores missing owners, so every screen swaps in Ask itself,
  and a client that trusted it would get a 409.
- `canPublish` ignores CLI callers, runs and agents, which
  `requireDecision` refuses.
- The setup screen (`automations/setup.tsx`) shows Allow and Decline with
  no write check, and ignores an open automation request.
- The build card (`builds/preview.tsx`) can't tell a request was already
  sent, because the build review has no proposal.

After this, the phone agent page, the setup screen and the build card show
exactly the buttons `actions` allows, in one order: Review, then Allow and
Decline, then Ask, then Publish. The build card's review is computed for
the draft as it would be proposed, so it knows the caller and the
requests on file.

### Automation list items

`AutomationItem` gains:

- `attentionCounts`: a count for each attention reason, over all the
  plan's jobs, not only the newest five. The web drops its `onlyReason`
  guess.
- `activeVersionId`, so a bulk retry stops fetching the whole plan.
- `actions: { retry: Allowed; stop: Allowed }` for the bulk controls,
  from the checks in `controlPlanJobs`.

`JobView` gains `actions: { retry: Allowed }` from `retry()`'s checks:
admin or the job's own principal, the job with an error and not running, its
start not missed, and within its expiry. The list and the plan page both use it.
Today the list shows Retry to any writer, and the plan page hides it from
the principal; the server disagrees with both.

## 6. Action details

`JobActionView` gains `tool: { registrationId, role }` and `detail`, read
from the action's stored `resolved_input` and `result`:

| `role`            | `detail`                                  |
| ----------------- | ----------------------------------------- |
| `calendar_book`   | `start`, `end`, `title`                   |
| `calendar_move`   | `from`, `to`, `title`                     |
| `calendar_cancel` | `start`, `title`                          |
| `email_send`      | `to`, `subject`                           |
| WhatsApp send     | `to`, `template`                          |
| Call              | `to` (the outcome is already on `call`)   |

Other tools have no `detail`. The run page then reads "Booked Sun 10:00"
and "Emailed dana@… · Your visit summary", times in the workspace's time
zone. Run titles keep coming from what woke the run, and the run's log line
(already stored, written by the plan or agent) stays its body.

These details are already visible to anyone who can open the job, through
the record and its events, so this adds no new exposure.

## Every client

The REST API, the SDK types and the MCP tools return the same fields.
`get_job_plan`, `get_automation` and `get_voice_agent` keep each item's
`text`, so an agent can still read access in plain words. The CLI prints
`text`.

## Out of scope

- The Hebrew plan page itself. This spec removes what blocks it; the
  translation is a web-only follow-up.
- The plan page's time zone (it uses the browser's; the list uses the
  workspace's).
- One outcome sentence per run beyond the existing log line.

## Acceptance checks

- Rewording any server `text` in this spec changes no screen. A test
  rewrites every `text` to "x" and the plan page, draft decision, phone
  agent page and run page render the same.
- `plain.ts` and `voice-agents/preview.tsx` have no regex, `startsWith` or
  substring test on a server field.
- A third-party tool named `calendar_sync` shows as a tool, not a calendar.
  Cancelling an event reads as cancelling.
- Raising `maxSends` from 40 to 60 shows one plain line in both languages,
  from the `limit` code with its numbers.
- For each phone agent case (proposer, admin, asked owner, read-only
  owner, CLI caller, open automation request), the three screens show the
  same buttons, and the server accepts every button shown. A table test
  calls each route for each case and compares it with `actions`.
- A plan with 30 failing jobs and 5 waiting answers shows "30" and "5" on the
  list, not a guess from the newest five.
- A job's principal who isn't an admin sees Retry on the list and the plan
  page, and the retry succeeds. A writer who isn't the principal sees no
  Retry.
- A run that booked a visit reads "Booked Sun 10:00" in the workspace's
  time zone.
- `get_job_plan` over MCP returns `access` items with `kind` and `text`.
