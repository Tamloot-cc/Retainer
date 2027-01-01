# Agents, rebuilt: the build contract for step 3

**Status** · Built and on hosted since 2026-12-31: WhatsApp in #569, calls in
#570. Tried on real phones the same day, with one check left ([§12](#12-done-means)).
This is the contract step 3 was built from. The design is [Agents, rebuilt](agents-rebuild.md).
[Step 1](agents-rebuild-step-1.md) and [step 2](agents-rebuild-step-2.md) are
built. Where this file and the design differ, this file wins for
step 3 and the design is corrected. Everything steps 1 and 2 say still holds
unless this file changes it.

Step 3 is "channels": an agent talks to people on WhatsApp and on the phone,
in the same loop as email. Today a separate conversation answers them and
reports back later, so a person can change their mind there while the
assignment still acts on what they said before. Here the assignment reads the
message itself, and gets the transcript when a call ends.

Server paths are relative to `packages/server/src/`.

## 1. Scope

| In step 3                                                        | Not in step 3                                          |
| ---------------------------------------------------------------- | ------------------------------------------------------ |
| WhatsApp on the workspace's number: receive, reply, templates, the 24-hour window, failed deliveries | Reactions, outgoing files, reading a file someone sent |
| The chat pause and the typing indicator                          | Members messaging an agent over WhatsApp or email      |
| Calls, in and out: briefs, tools on the line, the finished call  | Asking the text agent a question during a call         |
| Incoming `whatsapp` and `phone` triggers                         | Screens and the dry run (step 4)                       |
| Waking the agent at once for everything that delivers an event   | Moving the live agent, renaming tables, deleting Jobs, the text engine and Automations (step 5) |
| Measuring reply speed on hosted                                  | The always-on chat worker, unless §10.3 calls for it   |

A file someone sends is shown to the agent as a placeholder, such as
`[photo]`, with its caption.

## 2. Decisions already made

1. **A phone number belongs to the workspace**, as its Resend Inbox does. An
   operator assigns it, turns WhatsApp on and registers templates. An agent
   names the number it uses, and several agents can name the same one.
2. A WhatsApp message is an event that wakes a run. There is no text engine.
3. Voice is a transport. The container and its model, `gpt-live-1.1`, stay.
   No model runs between the ring and the answer.
4. No run starts while a call of its assignment is live. A call that comes in
   during a run is answered at once. The run learns of it between steps, sends
   nothing more to that person and ends with a wait.
5. Old voice agents are being deprecated. Nothing here is designed to run
   beside them.
6. Keeping two agents off the same trigger is the user's job. Nothing prevents
   it, and which one wins is not specified.
7. No approvals, no new safety rules, no backward compatibility.

## 3. Where the code lives

| Code                                                          | Change                                                      |
| ------------------------------------------------------------- | ----------------------------------------------------------- |
| `packages/shared/src/agents.ts`                               | `channels.whatsapp`, `channels.phone`, two trigger kinds, the new tools |
| `agents/{definition,triggers,start,tools,code,functions,local-tools,run,routines,wakes,runtime,context,guide}.ts` | Binding, starting, tools and steps, what the model sees |
| `job-runtime/{delivery,engine,actions,authority}.ts`          | When a chat is due, addresses, the call lease               |
| `whatsapp-channel/messages.ts`                                | The store of chat messages, saved in the caller's transaction (§5.2) |
| `voice-agents/{whatsapp-provider,whatsapp-transport,whatsapp-outbound,whatsapp-copy,twilio}.ts`, `job-runtime/whatsapp.ts` | Template checks, sending, status callbacks. Reused, without the join to a voice agent's line |
| `voice-agents/{conversation,outbound,session,prompt-budget}.ts`, `voice-agent-runtime/` | Admission, dialing, budgets, tokens. Reused, with the session built from an agent |
| `api/routes/customer-phone.ts`, `api/routes/voice-agents.ts`  | Two incoming hooks for agents; the voice runtime's routes serve agent calls |
| `extension-control/agents.ts`, `worker/agents.ts`, `lambda/{agents,api,extensions,consolidate,customer-egress}.ts` | Wakes, the pause, the way to Twilio |
| `worker/voice-agents.ts`                                      | Its sweep also ends lost agent calls                        |
| `packages/voice`                                              | The wire format stays                                       |

Rules about channels live in `agents`. The core gets resolved targets and
delivers events. The voice and agent packages know only the wire types.
Code shared with voice agents moves to where both can call it, so step 5 can
delete `voice-agents` without touching agents.

## 4. The definition

```ts
channels: {
  // email as before, and:
  whatsapp?: { numberId: string }
  phone?: {
    numberId: string
    instructions: string      // how to speak, and what to do with a stranger
    greeting: string          // the first words of an incoming call
    language: string
    voice?: string            // the installation's default without it
    tools?: string[]          // what the speaker can use on the line, default none
    maxSeconds?: number       // these three as in today's voice settings,
    silenceSeconds?: number   // with the same bounds and defaults
    record?: boolean
  }
}
// two more triggers
{ name, on: { kind: 'whatsapp' } | { kind: 'phone' }, do: { start: { goal, instructions? } } }
```

- A trigger needs its channel. It takes no `key` and no routine. It is only
  for people nobody is talking to: replies and sends need no trigger.
- The number, its WhatsApp switch, the voice and the names in `tools` are
  checked when a version is saved, restored or turned on, and the number again
  at use. A number the workspace lost gives `channel_unavailable`, naming it.
  Another number is never used in its place, and other tools keep working.
- Both channels need the workspace's conversation event type
  (`workspaceBindings.current.conversation.object`), because chats and calls are logged with it.
  Without one, saving says to bind it.
- `phone.instructions` is separate from the agent's instructions, which are
  written for the text loop and can be far too long for speech. Saving fails
  when they leave no room for a brief (`prompt-budget.ts`).
- Optional `phone.toolInstructions` replaces the speaking prompt for the tool
  backend. Include all action rules and privacy checks. Both models receive
  the same caller context. Existing versions share their phone instructions.
- `phone.tools` names built-in reads and writes, extension tools and the
  agent's own functions. Tools that send, call or manage the assignment are
  refused there, and so is a `codeOnly` entry.

### 4.1 Tools

| Tool                                           | Kind   | Offered                                   |
| ---------------------------------------------- | ------ | ----------------------------------------- |
| `whatsapp_send {to, text}`                     | send   | When listed in `tools`; in `ctx` with the channel |
| `whatsapp_template_send {to, templateId, variables}` | send | The same                              |
| `whatsapp_info {to?}`                          | read   | With `channels.whatsapp`                  |
| `phone_call {to, brief, opening}`              | ending | With `channels.phone`. Not in `ctx`       |
| `call_brief_update {text}`                     | own    | With `channels.phone`                     |

- `to` is a phone number in E.164 form. The agent sees it on the record and on
  every incoming message and call, so a person without a record can be
  answered. The server finds the records it matches and never picks between
  two people.
- `whatsapp_send` and `whatsapp_template_send` follow step 2: leave them out of
  `tools` and call them from a function, and every message goes through a check.
- `whatsapp_info` gives the full templates (header, body, footer, buttons,
  variables), and for `to` the window and who owns the chat.

## 5. WhatsApp

### 5.1 Whose conversation it is

An **address** is a channel, a workspace number and a person's number. One live
assignment owns an address, whichever agent it belongs to. WhatsApp and phone
are two addresses, so an agent with only WhatsApp never takes over calls it
cannot answer.

- An assignment gets an address when a trigger starts it from that person, or
  at the grant for its first send or call, before contacting Twilio. It takes
  both addresses it can use on that number where they are free. If it gets
  both, a call back reaches the same assignment. A definite refusal releases
  a new claim only if nothing else has used it.
- It keeps them while it is live, also while waiting, asking or paused. A chat
  is one endless thread, so ownership ends with the assignment. The default
  instructions say so: after answering, `wait`; `finish` only when the
  conversation is over.
- An owner whose active version no longer has the channel is not an owner.

What arrives on a number:

1. The live owner gets it. A paused owner gets the message or a missed-call
   event on resume. The caller hears the unavailable answer.
2. Otherwise an enabled trigger on that number starts an assignment and gives
   it the address and the event, **in the same transaction**. A queued start,
   as email has, would be too late for a ring. If exactly one record matches the
   number, the assignment is about it. If several do, it is about none, and the
   agent is told all of them: in its runs, on the phone and in its code
   (`ctx.assignment.contacts`). Retainer does not choose for it. A number on very
   many records is told as some of every type, with the total. A paused agent's trigger does the same,
   and the work begins on resume. The caller hears the unavailable answer.
3. Otherwise nobody answers. The message stays in the chat, a call is logged as
   missed, and both reach the timeline (§5.6).

A start makes the checks of `agents/triggers.ts` (`memberLost`, `startOrWake`):
the member's access, the stop rule and the number of live assignments. If one
refuses, nobody answers (3), and the receipt keeps the reason (step 2 §8.5).

Locks are taken in step 2's order (§8.3), with the chat and then the address in
the place of the email thread. Whatever locks a chat does it before the job,
also when it saves the result of a send.

Someone who hides their number has no address. Their message is only kept. Their
call can start an assignment, which cannot write back.

**Two assignments, one person.** A parent with two children has one phone.
The second assignment's send is refused with `address_owned`, naming the
owner's agent and assignment. It passes its message with `assignment_message`,
which today reaches only the same agent and here reaches any live assignment
of the workspace. The event names the sender, so the owner can answer it. The
owner's context lists the other live assignments about the same person.

### 5.2 Receiving

For incoming texts apply agents-rebuild §7.3. Carry teammate attribution
only on the verified delivery, never on the thread or the profile. Route quoted replies and numbered choices as in §7.3. A clear answer
from the named member closes the question and wakes the assignment once.


The API checks the Twilio signature and account as in
`api/routes/customer-phone.ts`. In one transaction the hook:

1. Finds the workspace by the number.
2. Saves the message in `whatsapp_number_messages`, whose key is Twilio's
   message ID within the workspace. A duplicate stops here. Under the chat
   lock, update `whatsapp_number_chats.last_inbound_at` only for a new
   message. Use the writes in `whatsapp-channel/messages.ts` without the
   best-effort wrapper or the 300-message cutoff on this path.
3. Routes it (§5.1). An owner gets a `message` with the channel, text,
   sender and matching records. On a new assignment carry it once in `start`.

After the commit it **awaits the wake** (§10.1), then answers Twilio with an
empty TwiML response. It never waits for the pause or a run. A failed commit
returns an error. A retry can safely deliver the message.

Save outgoing text and rendered templates in the same store, keyed by action.
Save or update the row with the action result, including a callback that
arrives first. Keep failed and uncertain sends labeled. Today's
`sendWithCopy` can lose the copy and timestamps it before sending. For agents
record the time we see Twilio accept it (§10.3). Today's upsert never changes a
`sent` row, so a later delivery failure must be let through to mark it `failed`.
Read the chat directly for context and `history_read`, once per message,
outside the email adapter. Use the saved author to distinguish what this
assignment sent from what a previous owner sent.

### 5.3 The pause

People send several short messages. A run waits 4 seconds after the latest and
at most 15 after the first one it has not read. Both are starting values.

- Nothing new is stored. When a chat message arrives, the assignment's next run
  time is computed from its unread events:
  `min(latest + 4 s, first + 15 s)`. A `start` that carries a chat message
  counts as one. Email and other events stay immediate, but do not cut a pause
  short: the run that follows reads them together. Compute the pause from
  WhatsApp messages alone. Keep any later retry deadline.
- The time is computed again wherever the next run is set, also when a run
  settles or fails with messages waiting. Today that sets it to now.
- The pause delays only the model. A run is the model's or a routine's, by its
  oldest delivery (step 2 §7). If that is a routine's, it runs at once and the
  messages keep their time. If it is a message, the routine waits its turn.
- **The woken worker waits.** It reads the time, sleeps with no connection,
  transaction or lease, reads it again and claims. A newer message moves the
  time, up to the limit. Several may wait for one assignment, and one claims.
- Every claim checks the time under the assignment's lock, including the
  schedule's and a retry's. The schedule's own pass does not sleep.
- Only a pending chat pause makes the worker sleep. A worker about to run
  out of time wakes another and stops. If a run or call owns the assignment,
  its end wakes any work left waiting.
- A workspace runs 4 assignments at a time by default
  (`RETAINER_JOBS_CONCURRENCY`), and a claim over that finds nothing. So the end
  of a run also wakes a pass over its workspace when other work there is due.
  Otherwise a fifth chat would wait for the minute schedule.

### 5.4 During a run

New messages are read between steps, as today. The default instructions say to
answer everything new in one message, and to follow a correction.

A message can still arrive while the model is writing its answer. So the last
check before a send goes out compares what the decision had read
(`inbox_seq`) with that person's latest message in the inbox, under the lock that
lets the send go. If there is a newer one the send is refused with `unread_events`, and
the next step shows it. The check covers sends inside functions, routines and
sends recovered after a crash, and it covers email and calls to the same
person. A send that already went out stays sent.

While a reply is being prepared the person sees "typing", with
`packages/agent/src/typing.ts`, as a best effort.

### 5.5 What can be sent, and when

What today's code does, checked, and what changes:

| Today                                                                     | Step 3                                      |
| ------------------------------------------------------------------------- | ------------------------------------------- |
| Free text is allowed for 23 hours after the person's last message, an hour less than WhatsApp's 24 (`voice-agents/lines.ts`) | Kept |
| That time is read from one conversation, which closes after minutes. Jobs send only templates | Read from the chat (`last_inbound_at`), whoever owned it |
| Templates are registered per workspace and are Utility only. Approval is checked with Twilio before each send, and the variables must match exactly | Kept |
| A plan lists the templates it may use, and the sender is a voice agent's line | Any template of the workspace, from the agent's number |
| Free text is cut silently at 1,500 characters                             | Up to 1,600, Twilio's limit. Longer is an error that says so |
| Free text gives back no message ID and its delivery is unknown            | It returns the ID and has the status callback templates have |

The context shows, for each chat the assignment owns, either "free text until
\<time\>" or "closed, only a template can be sent", and the names and IDs of the
templates. The refusals:

| Code                             | Says                                                           |
| -------------------------------- | -------------------------------------------------------------- |
| `whatsapp_window_closed`         | When it closed, or that they never wrote. Lists the templates, or says there are none |
| `whatsapp_invalid_variables`     | Which variables the template takes                             |
| `whatsapp_template_unavailable`  | Whether it is missing, changed or not approved                 |

Recheck the window at the send grant. Never turn text into a template automatically.

### 5.6 On the timeline

After 10 quiet minutes the agents worker logs the new messages as one
conversation. Include chats nobody answered. Mark new agent-channel messages
as awaiting logging in §5.2. Include due chats in workspace discovery
(`retainer_jobs_due`), even when there is no assignment.

Under the chat lock, recheck the quiet time. Log the event, store its body
and mark the included rows logged in one transaction. Use the chat ID as
`threadId` in `memory/event-bodies.ts`. Use the person's number as the
participant handle and link a record only for a unique match. The assignment
reads the chat without waiting for this. An agent's sends skip the event that
`whatsapp-outbound.ts` logs for each template today, or each would appear twice.

## 6. Calls

### 6.1 What the speaker starts with

The speaker answers independent questions during tool work. It groups routine
updates and confirms successful work once. Each handoff records its start,
action times, completion and the next voiced audio frame when available.
That frame can be unrelated to the result and does not prove playback.

Fixed voice rules, `phone.instructions`, and:

| Call                                  | Also                                                              |
| ------------------------------------- | ----------------------------------------------------------------- |
| Outgoing                              | The `brief` of `phone_call`, and its `opening` as the first words |
| Incoming, on a live assignment        | Its standing brief, its open items, and the person's key values   |
| Incoming, new, one matching record    | The person's key values                                           |
| Incoming, several matching records    | The records, then the key values of each. The agent decides who it is |
| Incoming, no match, or hidden         | Nothing                                                           |

- The **standing brief** is a text on the assignment: "if they call, here is
  where things stand". The agent writes it with `call_brief_update`, up to
  4,000 characters. The default instructions say to update it before ending a
  run in which something changed.
- Open items and values are read when the phone rings. They include a member's
  answer that no run has read yet, and win over the brief. The agent's `context`
  function does not run here.
- Give `fitOutboundBrief` an ordered list of entries: brief, open items,
  saved conversation summary, values. It skips entries that do not fit (`voice-agents/scope.ts`).
- A missing brief or a failed read never delays the answer.

### 6.2 Placing a call

`phone_call` ends the run, as `wait` does, and is alone in its answer.

1. Save the decision and reserve the action. Mark the call live at the
   dispatch grant, before dialing. A crash before grant leaves the usual
   recoverable reservation. After grant no run starts.
2. Twilio accepts: the run ends, waiting for the call.
3. Twilio refuses: the call is removed and the model gets the error.
4. The answer is lost: the action is `unknown` and the run ends too. The
   stream or a status callback can still prove the call was placed. If nothing
   does by the call's admission deadline, a `call` event with
   `dispatch_unconfirmed` is delivered. The action stays `unknown`, and nothing
   redials.

A callback, or even the end of the call, can arrive before Twilio's answer. Its
event stays due and the next run reads it. If the dialing worker dies after
grant, the same call evidence or admission expiry settles the interrupted
dial as a wait. Recovery never asks Twilio to create it again.

Dialing, ring time, answering-machine detection, minutes and places are today's
`OutboundCalls`. The rule of one hour between calls (`call_too_soon`) is
dropped: when to try again is the agent's judgment. On voicemail the call hangs
up, leaves no message and keeps no audio, as today.

### 6.3 A call that comes in

The hook routes it (§5.1) and admits it before it answers Twilio, with today's
admission, budgets and tokens. A second call to an assignment that is on the
line gets the "unavailable" answer and a missed-call event.

If a run is going on, it is not stopped:

- Tell it about the live call between steps, outside the inbox. Add
  `call` to `wait.for` in `packages/shared/src/agents.ts`. Accept
  `wait {for: 'call'}` only while a call is live. Then it is the only
  ending allowed. Check again at settlement so a pending `finish`
  cannot close the assignment during a call.
- Check under the assignment lock. While ringing or open,
  `JobEngine.claimDeliveries` leaves new events unclaimed and the cursor
  unchanged, including during the ending check in `agents/run.ts`.
  A record write can finish. Refuse new sends and dials to the caller at
  grant with `call_in_progress`. A routine has no model to ask for a wait,
  so settle it as waiting if it ends while the call is live, also where `over`
  in `agents/routines.ts` would finish the assignment.
- If hang-up wins before the wait settles, the call event is ordinary new
  input. Reject a stale wait with `unread_events`, or leave the event due
  if settlement already won.

While a call is ringing or live, nothing starts a run: no wake, wake-up, retry,
routine or last-day run. An assignment whose time runs out during a call ends
after it, and the call's tools work until then. Pausing the agent stops new
effects. Stopping the assignment hangs up.

Someone always reads what was said. When the run that placed the call, or was
going on as it came in, was the last one the limits allow, one more run reads
the call, once per assignment for each limit. A last-day run that could not be retried during
the call gets its time again when the call ends. The model's one budget handover answer waits for the call to end.

### 6.4 Tools on the line

The voice runtime's protocol stays. Each request becomes an action of the
assignment, in the same dispatch and history as a run's, with the same access,
limits and rules for unknown results.

- **A call has its own lease**: a `job_runs` row of kind `call`. It carries the
  member, the version and the accounts from the moment the call was admitted.
  Check access against those bindings on each tool request. The job's
  last text run may have used a different version or never run at all.
  Every query on `job_runs` that means a text run filters on the kind, among
  them `job_runs_open_uq`, `openRun`, run numbering, claiming, retries,
  recovery, run limits, concurrency, the context's last run, the model's latest
  run in `agents/routines.ts` and the runs a pause stops. Scope the
  unique run number in `db/schema.ts` by kind too.
- Save each request before dispatch with `saveDecision`, as a server
  decision on the call lease (`own`, so no model answer is counted). It has one action, the next number on that
  lease and `inboxSeq: '0'` because the speaker reads no inbox events.
  Under the assignment lock, first look up the runtime's request key
  (`tool_call_id`) on that lease. Return the saved action on a retry.
  Refuse a different tool or input under the same key. Text recovery
  considers only text runs, including when finding the last settled run.
- A function runs in the same worker and sandbox as in step 2, woken at once. If
  it is not done within the time the speaker can wait, the speaker is told it is
  still running and that the team will confirm. Use the wire result
  `unknown` with that reason. The action stays pending in Postgres.
  Start at 8 seconds and tune from the tests, always under the runtime's 20.
- Neither lease takes over the other's live actions. In particular, a text
  run's `recover` and `continueCalls` in `agents/run.ts` must skip the
  call's. If a function outlasts the call, its worker loses the lease at
  hang-up. The next text run
  continues the same action with its saved steps under step 2 §6.3.
  Its result is a late event. Refuse sends inside a voice function with
  `call_in_progress`. Carry that rule with the function on continuation.

No tool of an agent is marked as one that promises a message, so the runtime's
pass over promised messages does not run. What needs sending is done by the run
after the call.

### 6.5 The finished call

One transaction closes the call, ends its lease, stores the result and appends
one event. The stream's own finish, a status callback, machine detection and
the sweep use the same call ID. Machine detection marks voicemail and
requests hang-up. After stream claim, a status callback alone cannot end
the call and lose a transcript on its way. The sweep ends an unclaimed
ring at admission expiry and a lost stream a minute after its deadline
as `failed`. An expired incoming ring is `missed`.

```ts
{ kind: 'call',
  callId: string,
  actionId: string | null,              // the phone_call that placed it
  direction: 'inbound' | 'outbound',
  from: string | null, to: string,
  outcome: CustomerOutcome,             // today's outcomes
  reason: string | null,                // such as dispatch_unconfirmed, stream_lost
  startedAt: string | null, endedAt: string,
  summary: string | null,               // the runtime's, as today
  transcript: { role, text, at }[],     // today's bounds
  truncated: boolean,
  actions: { actionId, tool, status }[],
  eventId: string | null }              // the timeline event
```

The prompt shows the latest 30,000 characters of a transcript, and
`history_read` returns the rest by `callId`.

The call is also logged on the timeline, as today, with its transcript, and the
recording joins the same event later. The event for the agent does not wait for
either and is delivered even if logging fails. Nothing of the old Jobs delivery
runs. After an outgoing call that nobody answered the agent decides whether to
try again, with a wake-up.

## 7. Unknown results, limits and delivery

Step 1's rules hold. In addition:

- Twilio offers no repeat key and no lookup we use, so a send or dial whose
  answer was lost is `unknown` and is not repeated. It holds every send to that
  person, on every channel. Its targets are the phone number, which WhatsApp and
  calls share, and the records that match it, which email shares.
- The signed status callback settles it. For WhatsApp it carries the action and
  nonce. For calls it carries the conversation, which leads to the action.
- An outgoing call counts as one send, and each outgoing message as one. `sendGapHours` works as
  for email: an incoming message or call is a prompt, a failed delivery or an
  unanswered call is not. That includes the message or call that started the
  assignment: `promptingDelivery` knows a person's start only by its `eventId`,
  which these do not have. The guide says to set `limits` with a conversation in
  mind, and the context shows what is left.
- **A failed delivery wakes the assignment once**, with a `whatsapp_failure`
  event: the action, the number and the reason. Delivered and read are saved on
  the action, as today, and wake nobody. A refusal that comes at once is only the tool's error.

## 8. Data model

| Table                                            | Change                                                      |
| ------------------------------------------------ | ----------------------------------------------------------- |
| `job_threads`                                    | Addresses: provider `whatsapp` or `phone`, account the number's ID, thread the person's number. The number is the `account_binding`. A claim function of its own, since `claimJobThread` needs an extension account. A row whose assignment ended passes to the next, as today |
| `whatsapp_number_chats`, `whatsapp_number_messages` | The record of agents' chats (§5.2), and how far a chat was logged (§5.6) |
| `jobs`                                           | The standing brief                                          |
| `job_runs`                                       | A kind, `run` or `call`, and the call's bindings (§6.4) |
| `customer_conversations`                         | A call of an agent: the assignment and version in place of the voice agent's, and its lease. `customer_conversations_version` and the rule that an outgoing call has a record allow it |
| `job_triggers`                                   | Source kinds `whatsapp` and `phone`, also in the check `job_trigger_mode`. No unique index like email's (§2, 6) |
| `job_delivery_receipts`                          | One for each start by a message or call, with the trigger as its scope, as a schedule's. No `job_trigger_occurrences` row: that needs a record or an event |
| Inbox kinds                                      | `call`, `whatsapp_failure`; `message` names its channel     |

No line, voice agent or template grant is created for an agent.
`logCustomerEvent` and `recordings/customer-call.ts` read a voice agent's
version today. For an agent's call they take the agent's name and the
workspace's conversation event type.

## 9. Operations

No new route, tool or command. The existing ones gain fields, the same in REST,
SDK, MCP and CLI:

| Operation                        | Gains                                                            |
| -------------------------------- | ---------------------------------------------------------------- |
| Agent capabilities               | The workspace's numbers with their WhatsApp state, templates with their content, voices, and what is missing |
| Create, save, restore an agent   | The channels and triggers of §4                                  |
| Trigger activity                 | Starts from a message or a call, read from their receipts, with the number and the matching record. What a trigger refused, with the reason |
| Read an assignment               | Its addresses and windows, standing brief and live call          |
| Read runs and actions            | Calls with their outcome and event, and the delivery state of a message |
| `history_read`                   | WhatsApp messages and calls                                      |

An unanswered message or missed call is found on the timeline. The `agents`
guide gains WhatsApp and phone, with an example that uses both: sizing `limits`,
templates, writing a brief, keeping functions for a call short, passing a
message to the owner, what a lost result means, and where to see a call nobody
answered. It stops sending builders to voice agents for these. It also says
which text of earlier emails an assignment sees (#566, item 8).

## 10. Running it

### 10.1 Waking

Whatever delivers an event wakes the assignment, after its transaction commits
and before its process returns. A rollback wakes nothing. This covers incoming
messages and calls, status callbacks and finished calls, and also what waits for
the minute schedule today: imported email, peer messages, watches, record
triggers, and assignments started from code (#566, item 1). A captured trigger
that has no assignment yet wakes a pass over its workspace.

Today only the API wakes the agents function: for a member's action, a function
call and a version to check. `run-assignment` takes one assignment and starts no
triggers, and there is no pass over one workspace.

- **Hosted:** await acceptance of the async invoke of `RETAINER_AGENTS_FUNCTION`.
  Use `run-assignment` for one assignment. Add a workspace pass for captured
  triggers. A lost wake costs up to a minute, until the schedule finds the work.
- **Self-hosted:** the worker in the same process is signaled. Its one-second
  poll finds what a signal missed.

### 10.2 Two pull requests

`RETAINER_AGENTS` is on in production, so each goes live at the next deploy.
The first is **WhatsApp**, with addresses and waking. The second is **voice**.
What `retainer-cloud` needs is ready before each merge and listed in it:

| For      | Needs                                                                       |
| -------- | --------------------------------------------------------------------------- |
| WhatsApp | The wake target, permission to invoke it and the network path, for every function that delivers events: extensions, the consolidator and the agents function itself. The API has them |
|          | Enough concurrency in the agents function that waiting chats do not hold up others. It has 6 executions, each with up to 6 database connections, and a waiting chat takes one for up to 15 seconds. Its 900 seconds are enough |
|          | Customer egress that returns a text's message ID and passes its callback, deployed before sends are used, and reachable by what dispatches |
| Voice    | The voice origin, runtime secret, model, voices and call budgets for agent calls; the sweep |
|          | The voice image, deployed by hand only if `packages/voice` changed. Then a test of one stream, tool and finish against the live API |

Agents have their own incoming addresses, `/agents/hooks/twilio/message` and
`/agents/hooks/twilio/call`, on the same signed handlers. An operator points a
number at them in Twilio. So nothing looks up whether a number is old or new, and
a number in use today keeps working until step 5 moves it. Status callbacks
already name what they belong to and keep their addresses. With
`RETAINER_AGENTS` off, the two incoming addresses do not exist.

### 10.3 Reply speed

Measured on hosted, on 50 answered messages or bursts, cold starts included:
from the arrival of the last message that was answered to Twilio accepting the
answer. Use the incoming and outgoing times in `whatsapp_number_messages`
(§5.2). Report missing acceptance times separately. The pull request reports
the median and the 90th percentile, how many chats there were, and what got no
answer. It splits the time into the pause, waking and starting, and the model
with its tools.

The always-on worker removes only the waking and starting. So it is added, as a
pull request of its own in step 3, when **the median is over 8 seconds and
waking and starting take over 2 of them**. It follows the design's §9.1 and is
measured again. If the median is over 8 for another reason, the result says
which, and the fix is there.

## 11. Tests

Real Postgres, with a fake Twilio, signed forms and fake models. No test sends a
real email. Competing operations run concurrently.

| Area       | Must show                                                                         |
| ---------- | --------------------------------------------------------------------------------- |
| Addresses  | Two first sends at once have one owner. A trigger start against a send. The next assignment after an end. Two children with one parent, in one agent and in two. No owner and no trigger. A paused owner, and a paused agent's trigger. A refused start keeps its reason. A hidden number |
| Receiving  | The same message twice, also after its owner changed. The response waits for the wake and not for the run. A rollback wakes nothing |
| Timeline   | Two workers log a quiet chat once, including without an assignment. Another message starts the next event in the same thread |
| The pause  | Messages at 0, 3 and 6 seconds start one run at 10. Steady messages start at 15. Two waiters and the schedule claim once. A restart while waiting. A message during a run that settles. A routine due before and after a message. A fifth chat in a workspace at its limit |
| Correction | A message between steps, after the answer was saved, inside a function, and during the ending. No stale send, also after a crash |
| Sending    | Just before and after the window closes, never wrote, templates and each refusal, a text that is too long. With `sendGapHours`, the first answer to a person who wrote or called goes out |
| Results    | A crash before, during and after Twilio accepts, for text, template and dial. The hold across WhatsApp, calls and email. A callback before the answer. A failure that wakes once |
| Calls      | Each row of §6.1. Busy, no answer, voicemail. A ring during a run, a routine, a function and a retry. The time limit during a call. A pending finish yields to the call wait. Events stay unread. Finish, status and sweep at once give one event. A lost worker and a lost stream |
| On the line | A repeated record write commits once. A quick function, a slow one, one still running at hang-up resumes once with saved steps. A concurrent text run cannot take it over or replay the speaker's decisions |
| Outside    | An agent built through MCP, and again through the CLI: chat, call, follow up. The voice container in Compose |
| Models     | The TLA+ models in `docs/tla/agents` gain the pause, the address and the call lease, each new guard with a mutant. In step 2 they found gaps the tests had missed |

## 12. Done means

- The tests of §11 pass, with `pnpm lint`, `pnpm typecheck` and `pnpm test`.
- On hosted, an agent built with only the guide and MCP or the CLI answers a real
  WhatsApp chat with a correction in it, sends a template after the window
  closed, and hears about a failed delivery.
- The same agent calls a test phone, takes a call back into the same assignment
  with an answer a member gave in between, uses a tool on the line, and follows
  up in a normal run.
- The measurement of §10.3 is in this file, with the decision it led to.
- The pull requests list what changed in `job-runtime` and what step 5 deletes.

What was done, as of 2026-12-31:

- The tests of §11 pass, in CI and with the voice container in Compose. The
  TLA+ models pass and each mutant breaks its invariant.
- **On real phones, 2026-12-31, on hosted.** One agent, built with only the guide
  and the CLI, on a number moved to the agent hooks for 28 minutes:
  - It called a test phone, asked a member about Fridays, and waited. The person
    called back into the same assignment and heard the member's answer. The voice
    moved the appointment during the call, and the next run checked the record.
  - When someone with another name answered, it gave no details and asked.
  - Two WhatsApp messages, the second a correction, got one answer and one
    change, to the corrected time.
  - It sent a template to a number that had never written. Twilio could not
    deliver it (63024). The assignment heard and did not send again.
- **Not done:** a template that arrives after a real 23-hour window closed.

**Reply speed (§10.3).** 50 answered messages or bursts, 6 of them in two parts,
all in one chat, from arrival to Twilio accepting the answer:

| Seconds                                  | Median | 90th percentile | Longest |
| ---------------------------------------- | ------ | --------------- | ------- |
| All of it                                | 9.3    | 11.7            | 12.7    |
| The pause                                | 4.0    | 4.0             | 4.0     |
| Waking and starting                      | 0.1    | 0.2             | 0.3     |
| The model with its tools, and the send   | 5.2    | 7.6             | 8.6     |

No acceptance time was missing. One more message got no answer: Twilio refused
it before it reached us (14107, its guard against loops, at about 100 messages in
20 minutes). The chat was steady, so cold starts are hardly in these numbers.
The first message to the agent started 0.3 seconds after its pause.

**Decision: no chat worker.** The median is over 8 seconds, but waking and
starting take 0.1 of them, and the worker removes only those. The time is in the
pause and the model, so a faster reply has to come from there.

**Cost.** An answer cost about 5 cents with Sonnet 5.6. An assignment that watches
a record also wakes for every change another assignment makes to it: here 19 moves
of one appointment cost the watcher about 70 cents.

**Moving a number.** Twilio applies a call address at once. A WhatsApp sender's
new address took between 5 and 8 minutes, though its API showed it right away.
Until then messages go to the old address, so keep both sides answering.

## 13. Left to the implementer

- Names of columns, indexes and internal functions.
- How wake targets are collected until the commit.
- The wording of default instructions, voice rules and errors.
- How the context lays out a chat, within step 1's sizes.

Ask before changing anything in §2, §5.1, §5.4, §6.4's lease or the `call` event.

## 14. Choices, and what was rejected

| Chosen | Rejected, and why |
| ------ | ----------------- |
| One owner per channel, number and person, both channels taken together | One owner for both channels: an agent with only WhatsApp would take over calls it cannot answer |
| The existing WhatsApp message and chat rows, saved in the transaction | A new receipt table: these already hold the message ID, both directions and the last incoming time |
| One timeline event for each quiet stretch of a chat | One per message: it floods the person's timeline |
| The pause computed from unread events, waited out by the woken worker | A stored timer can disagree with the inbox. A delay queue is new infrastructure |
| The check for a newer message when the send goes out | When the send is saved: it misses functions and recovery |
| Placing a call ends the run | A send followed by a wait: the run could go on writing to the person |
| A call has its own lease beside the run's | Stopping the run when the phone rings: its work would have to be recovered |
| Writes and functions allowed on the line | Reads only: the agent could not book during a call |
| Incoming hooks of their own | Shared ones: each message would need a lookup of old agents |
| The chat worker only when waking and starting are slow (§10.3) | Whenever the median passes 8 seconds, as the design suggests: it cannot shorten the model's time |
