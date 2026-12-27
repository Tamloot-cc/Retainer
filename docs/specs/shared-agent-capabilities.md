# One set of capabilities per agent

**Status** · Accepted, 2026-12-25. First version built, see [§9](#9-what-the-first-version-does)
for how it differs from the design. Extends the [clinic agent](automation-agents.md)
and specifies the shared tools in [Persistent agents §6](persistent-agents.md#6-tools-and-channels).
Works with the current Jobs and live conversation engines. The
[recovery experiment](persistent-agents-evaluation.md) can proceed independently.

## 1. What a person sets up

Give the clinic coordinator permission to read appointments, save patient
preferences and share a treatment proposal. Set this up once. If Dana says
“Please call after four” by email, on WhatsApp or on the phone, the agent
can save the same fact on the same patient. A scheduled follow-up can use
the same tools even when nobody is talking to the agent.

**Every enabled capability belongs to the agent and is available by default
wherever it works.** Connecting another channel requires no second list of
tools. Show what becomes reachable before saving that change. Installing a
tool in a workspace never enables it for an agent by itself.

Three questions have different answers.

| Question | Example |
| --- | --- |
| What may the agent do? | Create a link to the published treatment proposal. |
| Whose data may it use now? | Dana's records and the permitted records linked to her. |
| How may it deliver the result? | Reply on WhatsApp or send from the clinic mailbox, including during a phone call. |

A phone call can initiate a WhatsApp send. Turning off WhatsApp blocks that
send from every context. It leaves saving a fact during the call available.
Ending a call requires an open call. Missing implementation in one engine
is a product gap and cannot be declared a channel restriction. The one
exception for now is changing contact details and family (§4).

This covers customer-facing automation agents, including agents without a
plan. Email requires a message routed to an existing assignment or a
trigger that starts one. Connecting a mailbox alone does not start work.
Standalone Jobs, the signed-in member's Assistant and its WhatsApp
client keep their own authority. No new scheduler, routing model or approvals.

## 2. What changes

Today [the settings table](../../packages/web/src/routes/automations/abilities.ts)
combines two sources. It labels the plan's grant as work (often displayed as
Email) and reads phone and WhatsApp from each live action's channels.
[Jobs](../../packages/server/src/jobs/agent-bridge.ts) also depends on what
plan code offers for a particular turn. [Live actions](../../packages/shared/src/voice-agents.ts)
have their own schema. Combining the two lists in the UI alone would promise
tools the model cannot call.

```text
Workspace catalog ── choose and bind tools ──► Published agent version
                                                       │
                         ┌─────────────────────────────┴─────────────┐
                  Assignment run                         Live conversation
            email, timer, other wake                     WhatsApp, phone or browser
                         └─────────────────────────────┬─────────────┘
                                            Shared tool dispatch
                                                       │
                                     Records, memory, pages, calendar,
                                     extensions and delivery services
```

The engines still own when to run, streaming, leases, interruption and
recovery. Both ask the same service which tools to offer and call it to act.
Email is a source of events and a delivery option. Background work is an
execution context. Neither owns CRM permissions.

## 3. One definition and one path to execution

1. **Catalog.** Each operation has a stable key, description, input and
   result schemas, effect type, required bindings and context, scope checks,
   preview behavior and handler. Include native operations, installed extension
   tools, communication and assignment controls. Reuse existing operation
   identities. An extension must declare and satisfy the customer tool and
   scope contracts. Workspace administrative tools stay outside this catalog.
2. **Agent version.** Store one list of named capabilities on the published
   agent version. Each binds a catalog operation to its allowed objects,
   fields, values, relations, accounts, pages, recipients and limits as
   applicable. Preserve multiple uses of one operation, such as booking a
   consultation and booking a checkup with different fixed values. Compare
   stable IDs and bindings, never translated labels. Store channel connections
   separately. No per-channel copy of a grant. Give each binding a distinct
   model tool name or an unambiguous selector. Resolve it within the pinned
   version and the tools offered for this turn. Never select a binding by
   operation alone or let arguments override fixed values.
3. **Publish.** Resolve schema IDs, accounts, dependencies and tool contracts
   together. Validate against every applicable runtime, including provider
   schema and tool limits. Today a live agent takes at most 30 actions, and
   outbound calls budget 15,000 tokens for instructions and 480 for
   the greeting. Recheck the assembled prompt at call time. Reject unsupported
   configurations with the exact capability and remedy. Never truncate the
   list. Reuse existing publication, [trust](agent-trust.md), account consent and undo rules. Show the actual
   increase in access, including new ways to invoke an existing operation.
4. **Offer.** Resolve a server-owned context from the assignment or live
   session. Generate model tools from the published bindings. The same
   capability has the same meaning, arguments, constraints and result in
   each engine. Adapters can translate handles and provider syntax. A
   session control such as hang-up needs a call, and a timer needs an
   assignment. A calendar lookup needs neither. Report unmet prerequisites
   in inspection and preview.
5. **Invoke.** Resolve the binding again by ID. Validate inputs and apply
   current authority, scope and limits before dispatch, even for a direct or
   replayed request. Bind actor, workspace, source, account and recipient
   from trusted state. Return only authorized fields. Distinguish empty,
   partial, denied, pending, uncertain and completed results. A stale tool
   call cannot bypass the check by supplying another channel or record ID.

Put public contracts in `packages/shared`. A server module in the Admin
layer owns catalog resolution, policy and dispatch. Jobs and Voice supply
trusted context and effect reservation through narrow interfaces. Each
feature owns its operations and data. Keep provider code and session state
out of the catalog. Derive disclosures, preview and actual tools from the
same resolver. Add a tool once, with a shared contract test, without edits
to separate engine allowlists or a web label switch.

### Example binding

Illustrative authoring shape. Resolve names to workspace IDs before saving.

```yaml
capabilities:
  - id: remember_preference
    operation: records.remember
    object: person
  - id: treatment_proposal
    operation: create_page_link
    page: treatment_proposal
    inputs: { patient: current_patient }
  - id: send_proposal
    operation: whatsapp.send
    account: clinic_number
    recipient: current_patient
    template: proposal_ready
```

The page binding names no version. As in Jobs today, a new link uses the
page's published version and then stays on it.

This excerpt assumes the necessary patient reads are granted. Publishing
must identify missing dependencies instead of adding permissions implicitly.
The agent can use these bindings while handling email, WhatsApp, a call or a
timer. A missing patient prevents patient-specific operations.

## 4. Scope and effects

**One permission does not give every caller the same records.** Keep the
[assignment fence](jobs-agent-fence.md) and [live matching rules](voice-agents.md).
A run starts from its focus. A conversation starts from its matched records
and declared links, even without an assignment. For actions on behalf of an
assignment in a conversation, require both scopes. Never union them or borrow
another assignment's recipients. A caller without a match can still use
public knowledge, availability and explicitly allowed intake actions.
An ambiguous recipient must be resolved before disclosure or delivery.

A public browser call starts with no matched records. A name or number
supplied in conversation cannot establish a match. Intake adds only the
new record to that conversation, without following links or looking up
existing records. Invalidate its handle on merge.

The two scopes differ today, so sharing tools does not by itself make them
behave the same.

| | Assignment run | Live conversation |
| --- | --- | --- |
| Starts from | The focus record | Records matching the number, or the called record and the assignment's focus |
| Reaches | `fence.family` and records pointing at the family | `records.links`, up to 50 records |
| Resolved | At every read and action | When the conversation starts, plus records it creates |
| Contact details and family links | Never writable | Writable when an action binds the field |
| New family member | Never | Allowed by a `create` action |

**Keep these two scopes for now.** Each engine passes its existing scope to the
shared dispatch, so there is no new scope to store or convert. Assignments
keep the "Never" rows. A live conversation can still change contact details or
family links, or add a family member, when the agent has an action for it.
Show those capabilities as "Only in a live conversation". This accepts that a
caller using a patient's phone could change that patient's contact details.
One fence for both, as in [Automation agents §3.5](automation-agents.md#35-the-fence),
is later work.

- Apply scope to the initial brief, tools, queries, linked records, event
  participants, page inputs, results and outbound recipients. Enforce it
  before pagination and aggregation. Recheck current links on reads and
  writes. A handle identifies a record but never proves continued access.
  A scoped query can discover a new appointment linked to the matched
  patient without adding a new patient to the conversation.
  Preserve the assignment fence against changing contact details or relations
  to acquire access. A change made in a live conversation never adds existing
  records to that conversation. Keep outside correspondence confined to its
  authorized thread.
- A tool may initiate delivery through any enabled, bound destination.
  Check consent, opt-out, recipient, template or reply window, sending limits,
  channel state and account access at dispatch. Never substitute a different
  account or route on failure. Prevent overlapping calls to the same person.
- Pin the published version for each run or live session. Intersect it with
  current authority on every invocation. Revocations, pause, disconnects and
  narrower bindings apply immediately. New powers wait for the next session
  or eligible run. Keep existing assignment authority ceilings until upgraded.
- **The agent decides whether to repeat an action.** Give it the person's
  recent sends, calls and bookings from every channel and assignment,
  including pending ones, and let it check again before acting. The server
  does not block a second send because another engine made a similar one.
  Dana may ask for the proposal again, or ask to always get information on
  both WhatsApp and email. The agent can save that preference and follow it
  through its enabled destinations. The protection below only stops one
  action from running twice through a technical retry.
- Preserve Jobs' stable intents and live action deduplication. Reserve each
  effect durably before execution. Reuse its identity across provider retries,
  reconnects and handoff to a worker. Persist the outcome before reporting
  success. An unknown send blocks a repeat until reconciled. A slow operation
  returns a pending reference and its eventual result reaches the originating
  session or assignment. A hang-up cannot silently lose accepted work.
  Log version, capability, context, target, delivery route and outcome with
  existing redaction. Keep private URLs out of general logs.

### Jobs compatibility

Generate the owned plan's maximum authority from the agent version. A plan
may use less through deterministic code. Its direct calls must pass the same
policy. Existing plan code cannot add powers or decide the model's tool list.
An agent without a plan has no assignment runs. Its capabilities apply to
live conversations until it gets a plan, and inspection says so.

For each enabled effect, compile the required intent steps and allocate
stable slots through the existing Jobs mechanism before a model turn. Keep
job-wide identities for once-only effects and bounded, distinct identities
for repeatable ones. Preserve any existing stricter intent and usage limits.
In particular, flag turns that deliberately omit effects during conversion.
Require a revision before converting a plan that relies on those omissions
for safety. Never fill in missing slots on an existing plan revision.
Persist the allocation for replay of the same turn. Exhaustion returns a
limit result. Never mint a fresh slot to retry an uncertain action. If a
legacy plan's intent semantics cannot be preserved, require a plan revision
before conversion. Removing slots belongs to the separate recovery work.

## 5. Clinic acceptance case

Use a synthetic workspace with patients, appointments, tasks and conversation
events. Exercise all seven rows in phone calls, WhatsApp messages and calls,
email-triggered runs and timer-triggered runs, given the same authorized
patient and prerequisites.

| Capability | Required behavior |
| --- | --- |
| Read patients | Fetch allowed fields on demand, including changes since the opening brief. |
| Read appointments | List the patient's linked appointments with current times and status. |
| Read tasks | Return only the permitted linked tasks and fields. |
| Update tasks | Change allowed fields on an in-scope task. Preserve normal write and conflict results. |
| Save patient facts | Use the existing memory operation. Cite the source event. If the conversation event is finalized later, persist the pending fact with its turn and complete it once with that event. |
| Read conversations | Query scoped conversation events, including dates and summaries. Exclude unrelated group events. Full content requires separate authority. |
| Share a personal page | Issue a link for the bound published page and authorized inputs, then deliver it through an allowed route. |

Live actions can already read and update patients and tasks that were in
scope when the conversation started. Listing current appointments or tasks
needs a scoped query, because a live `read` takes one record handle and new
records from elsewhere do not appear mid-conversation. The last three rows
have no live action at all. Recent summaries in the brief do not satisfy
a request to search conversations.

**Example.** During a call Dana asks for the proposal on WhatsApp. Check
the destination first. Use [Pages](pages.md) to issue one link, then send
it through the clinic's WhatsApp account. Persist separate outcomes. If the
send fails definitively, reuse the still-valid link on a permitted retry.
If acceptance is unknown, reconcile first. If WhatsApp is off, explain that
and offer an available alternative. Never say “sent” after link creation
alone. The same flow works when Dana asks by email or WhatsApp.

This send is new work. The live `whatsapp_template` action only confirms a
booking, on an inbound conversation, to the caller's own number, with consent
recorded. Jobs can send any approved template it is granted. The shared
operation must cover both and keep the consent check. Today's limit of one
confirmation per booking becomes the agent's judgment, as described in §4.

Include the reverse direction. A booking or intake action defined for live
service must be callable in a run when its prerequisites and fence allow it.
Keep slot locking, calendar coverage, busy-only reads and booking conflicts.
A job cannot create a family member forbidden by its fence.

## 6. Setup and interfaces

Replace the channel matrix with one **What the agent can do** list. Show
the bound objects, fields, accounts, scope and limits. Show channels and
their connection state separately. Distinguish tools from context supplied
automatically. Surface concrete exceptions such as “Needs an active call”
or “Reconnect the clinic calendar”. Show link creation and sending separately.

Extend `get_automation_capabilities`, `get_automation`, `prepare_automation`
and preview through MCP, REST, SDK and CLI. Expose the catalog, saved
bindings, effective tools for a sample context, reasons for exclusions and
the version diff. Return display names beside IDs. Give actionable errors
without leaking hidden accounts or records. Support edit, restore and undo
through the same flow. Keep the web app on the SDK. Update agent guides,
examples and English and Hebrew UI copy. Limit real preview reads to the
intersection of the tester's access and the sample context's scope.
Preview uses synthetic effects and must never send, book, save a fact
or issue a usable link.

## 7. Migration and rollout

1. Build the resolver and compare it in read-only mode against existing
   grants, live bindings, slots and disclosures. Inventory asymmetric access,
   incompatible fields, accounts, identity rules and limits. Existing
   published versions continue to run unchanged.
2. Implement the shared handlers and both adapters. Validate the clinic case
   before offering conversion. New agents use one definition. For existing
   agents, propose a version with the combined capabilities and a precise
   access diff. Never silently take the union or drop actions. Require
   explicit resolution of incompatible bindings. When a member's account
   becomes usable in another engine or on another line, get that member's
   consent before publishing. Keep the existing version
   active until the replacement passes publication checks. Use normal edit and trust rules for publication.
3. Publish the agent and any derived owned-plan revision together under
   expected revisions. A conflict or failed check leaves both unchanged.
   Preserve assignment history, wakeups, existing effect identities and
   channel routing. For work pinned to an older version, keep its original
   upper bound and enforce current revocations. Block an operation if its
   binding cannot be mapped safely. Restore through the same checks without replaying
   prior sends or bookings.
4. Remove duplicate authoring and dispatch paths after legacy versions and
   active work no longer depend on them. Retain historical inspection.
   Deployment alone must never broaden a running agent's access.

## 8. Release checks

- **Contract tests** enumerate the catalog. For equivalent contexts compare
  offered operations, normalized schemas, authorization decisions and
  results across adapters. Require a declared prerequisite and a failing
  fixture for every omission. A newly registered CRM operation appears in
  both engines without an adapter change. Exercise two bindings of the
  same operation with different fixed values and reject attempts to mix them.
  Contact and family changes work in a live conversation and are refused in
  an assignment run.
- **Real Postgres** exercise all seven rows, inbound and outbound calls,
  an unmatched caller, a related child, another family, an outside thread,
  revoked access mid-call and forged handles. Test a public browser caller
  giving an existing patient's number and an appointment reassigned after
  the brief. Deny access to the existing patient and the reassigned
  appointment respectively. Race two bookings, two
  publications, link issuance retries and fact finalization. Verify one
  effect per intent and no cross-family data in context or results.
- **Recovery** interrupt after link creation, after provider acceptance and
  before fact finalization. Replay with a new worker and tool-call ID.
  Verify no duplicate send, link, fact or booking and no lost pending work.
- **End to end** configure once through the documented agent workflow,
  inspect through every interface, then exercise email, WhatsApp, phone and
  a timer. Disable one destination, restore a version and compare actual
  tools against preview and settings in both reading directions. Test a
  legacy conversion with conflicting bindings and a rollback with active work.

## 9. What the first version does

The agent version's `actions` are its capabilities. **An action without
`channels` is shared:** the agent has it in calls, WhatsApp chats and its
assignments, with the same name, arguments and result. An action that lists
channels keeps exactly those live channels, so published versions behave as
before. Leaving `channels` out counts as new power, and an account owner whose
calendar or mailbox it uses must consent again.

| Part | Where |
| --- | --- |
| Contract, including the new `list`, `remember`, `conversations`, `page_link`, `whatsapp_send` and `web_search` kinds | `packages/shared/src/voice-agents.ts` |
| What a capability reads and sends, for both engines | `voice-agents/capabilities.ts` |
| Live conversations, with links to the person rechecked on every action | `voice-agents/actions.ts`, `scope.ts` |
| Assignment runs | `voice-agents/assignment.ts`, offered through `jobs/agent-bridge.ts` |
| Where each capability works, and why not | `voice-agents/availability.ts`, returned as `capabilities` by `get_voice_agent` and `get_automation` |

It is simpler than the design above in these ways.

- **No separate catalog.** The action kinds are the catalog, and each engine
  has its own executor over the shared helpers. A new kind needs a case in
  both. The contract test in `shared-capabilities.test.ts` compares what each
  engine offers with what the status reports, and the arguments of both.
- **The plan's grant stays separate.** It is reviewed as before and covers
  the plan's own code and its slots. A capability is checked against the live
  agent version instead, on every use, and never widens the grant. Pausing
  the agent, or publishing a version that drops or changes the capability,
  ends it at once, in open calls too. A turn keeps the version it was offered,
  so a changed capability never runs under its old instructions.
- **No slots for capabilities.** The server names one intent per distinct
  request, so a retry has one effect. A send can be repeated in a later run.
  One run has at most 20 effects through capabilities, and the plan's send
  limits still count. Plans with slots work unchanged.
- **Web search is run by the model's provider.** `web_search` takes only a
  description and needs no extension. Chats and assignments use Anthropic's
  `web_search_20250305`, with at most 5 searches in one request to the model.
  Calls use OpenAI's own `web_search`, because OpenAI's models run the call.
  Retainer never runs the search, so it cannot check the words searched for:
  only the prompt says to leave out names and anything else about the person.
  A turn already running keeps the tool until it ends, unlike the capabilities
  above.
- **Consent is checked twice** for a WhatsApp message from an assignment: when
  the agent asks, and again as it goes out.
- **A page link's key** stays out of conversation summaries and action logs.
  They show `/p/…`.
- **Names.** A shared capability cannot take the name of a tool assignments
  already have. Publishing says so.
- **Assignments name records by ID** and conversations by handle.
- **No conversion tool.** Edit the agent and leave `channels` out. The usual
  version diff and consent apply.
- **Email** has no kind of its own. An agent sends it with a `tool` action or
  the plan's slots, as before.
