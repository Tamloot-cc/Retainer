# WhatsApp templates from Jobs: spec

Status: **built** 2026-12-14 (#416). High level: what it does and what it must
hold, not how it is built.

A voice agent's number answers WhatsApp messages, but only within 24 hours of
the person's last message. To reach someone outside that window or for the
first time, a [job](jobs.md) can send a template Meta approved, to confirm a
booking or remind someone of it. It is the "outbound WhatsApp" that
[outbound calls](voice-agents-outbound.md) §12 left for later.

## 1. In short

```
 appointment created ──▶ job ──▶ template ──▶ person
                                    │           │ replies
                                    ▼           ▼
                        event on the timeline   the number's agent answers
```

- The operator writes templates and gets them approved, outside Retainer.
- A workspace is given the templates it may send.
- A plan names a number and the templates it may send from it. A person
  approves that, as for emails and calls.
- A job sends a template to a person on a record and fills in its variables.
- The message is on the timeline and can give the answering agent context.

The workspace agent sends by preparing a job for a person to approve, as it
does for a call. A button on a record is a plan with a record action.

## 2. Templates

**Written in Twilio.** The operator creates each one in Twilio's Content
Template Builder or Content API and submits it for WhatsApp approval, which
usually takes minutes. A submitted template cannot be edited: new wording is a
new template. The template should name the business, since the sender's
display name may differ.

**Registered to a workspace** by the operator:

```
retainer-ops whatsapp template add <HX…> --workspace <slug|id>
retainer-ops whatsapp template remove <HX…> --workspace <slug|id>
retainer-ops whatsapp template list [--workspace <slug|id>]
```

`add` reads the name, language, category, text, variables and status from
Twilio. It accepts only a supported template **approved as Utility**. Meta
can approve a Utility submission as Marketing. Hosted workspaces share one
Twilio account, so each sees and sends only the templates registered to it.

**Rich templates.** Version 1 sends text with an optional header, footer and
buttons: quick replies, up to two links and a phone number
(`whatsapp/card` and the simpler Twilio types). A link's address may end in a
variable. Tapping a quick reply sends its text back as a message.

## 3. What a plan is allowed

The plan's grant gains `messages: { numberId, templates }`.

- **The number** is assigned to the workspace, takes WhatsApp, and has an
  unpaused agent with a valid published version. No outbound call greeting
  is needed.
- **The templates** are an explicit list of registered template IDs. A new
  template needs a new approval of the plan, even if it has the same name.
- **The review** shows the sender and each template's language, text,
  placeholders, buttons and their destinations.
- `get_job_capabilities` lists the numbers and templates, with their text and
  variables, so the builder can write a plan.

## 4. Sending

```ts
await retainer.whatsapp.send(
  { scope: 'job', step: 'confirm', item: appointment.id },
  { object: 'person', id: patient.id, template: '…', variables: { '1': '…' } },
);
```

The job's agent gets the same thing as a `send_whatsapp_template` tool,
through a slot the plan declared.

- **Whom:** a live entity record the plan may read with `records.get`, with
  exactly one distinct valid number in the attached agent's matching fields.
  A raw number is refused.
- **Variables:** exactly the template's variables, one line of text each.
  A link variable fills only the suffix of the approved URL.
- **A send like any other.** Job scope, `maxSends`, `stopWhen`,
  `sendGapHours`, Unknown outcomes and authorized resends apply unchanged. A
  dry run sends nothing.
- **Before dispatch**, recheck the line, the workspace registration and
  the plan's grant for this template, including on authorized resends. Refuse if Twilio
  cannot confirm the template is still approved as Utility. Meta can pause
  it or change it to Marketing after registration. As for a call, a refusal
  before dispatch is a Failed action that was never sent: it is not counted,
  and the same intent may try again. So a failed check with Twilio does not
  use up the step.
- **At most once per intent.** Commit submission before asking Twilio.
  Recovery and authorized resends cannot change the sender, recipient,
  template or values. Refuse if the record's number has changed.

Retainer enforces no sending hours, as for calls. The plan picks a sensible
one, and the guide says so.

## 5. After sending

**The job.** Done means Twilio accepted the message. A definite refusal is
Failed, with no event. A lost answer leaves the action Unknown until a
signed callback proves acceptance. Never resend automatically.

**The timeline.** Each accepted message becomes one outbound event of the
sending line's then-published event type, with the person as participant,
and the job's focus record in `about` if present. Its summary says that the
business sent a WhatsApp message and gives the filled-in text: the answering
agent's brief shows only an event's date and summary. As for placed calls,
the event itself cannot start or wake jobs. Failure to log it never undoes
acceptance.

**Replies.** The person's reply opens WhatsApp's 24-hour window. The
number's agent handles it under the usual [message line](voice-agents.md)
limits. A quick reply is ordinary text. The template event can appear in
the brief alongside other appointments or fall outside its limits. The
agent asks when the reference is unclear and uses only its published
actions. The reply has no direct route to the sending job. Existing
triggers on the conversation event or record changes still apply.

**Delivery.** Twilio can accept a message and fail it later: no WhatsApp on
the number, the person blocked the business, a paused template. Twilio calls
a message `sent` before WhatsApp delivers it, and it can still fail minutes
later. Show delivery separately on the job action and event. Match signed
callbacks to the original workspace, action and Twilio message ID, even
when they arrive before the send response. Duplicate or older reports
cannot create a second event or undo a final result. A failure goes once
to the sending job with the action ID and reason if it is still live. A successful delivery does not
wake it: nearly every message is delivered, and the run would decide nothing.
An ended job keeps the status without reopening. The failure wakes the job
like a timer, not like the person writing. A message that failed does not
count for `sendGapHours`, as an unanswered call does not: the person
received nothing, and "WhatsApp failed, so call" would otherwise be
refused. It still counts toward `maxSends`.

## 6. Consent

Meta requires that a person agreed to get messages from the business, and
judges the sender by how people react. As for calls, Retainer keeps no
consent field. The workspace is responsible. `stopWhen` and `sendGapHours`
apply to the job's focus record. A job focused on an appointment must
check any opt-out on the patient separately before sending.

## 7. Hosted

The API and the extensions function have no route to Twilio, so they use
`customer-egress` to check approval and send the template. The ops
function, where `retainer-ops` runs, has no route either and calls no
provider today, so `template add` reads the template through
`customer-egress` too. The status callback is on the API. `retainer-cloud`
changes to match.

## 8. Not in version 1

| Later                                     | Until then                                      |
| ----------------------------------------- | ----------------------------------------------- |
| A reply goes directly to the sending job  | The agent uses its published actions            |
| The agent sends a template during a call  | A job starts when the appointment is created    |
| Creating and submitting templates in Retainer | The operator does it in Twilio              |
| Marketing and authentication templates    | Utility only                                    |
| Media headers (image, document)           | Text and buttons                                |
| Direct Send                               | Approval before sending                         |
| Text the job writes, with no template     | Templates only                                  |
| Moving to another wording by itself       | The job is told, and a person changes the plan  |

### Revisit Direct Send

[Direct Send](https://developers.facebook.com/documentation/business-messaging/whatsapp/direct-send)
sends a Utility message without waiting for approval, and Meta reviews it
afterwards. Our account is eligible, and on 2026-12-14 a Direct Send template
reached a phone that had never written to the number. Version 1 does not use
it: templates are written ahead of time, so the wait costs nothing and the
verdict comes before anyone receives the message.

Look again when either is true:

- A new wording has to go out at once. In Twilio it is a `direct_send` flag
  on the approval request ([Twilio](https://www.twilio.com/docs/whatsapp/direct-send),
  a public beta), with link and quick-reply buttons only and no emojis. Plans
  would not change; `add` would also accept such a template.
- Jobs should write their own text. Meta's API sends Direct Send text with no
  template at all. Twilio documents it only through templates, so this needs
  another way to Meta.

## 9. Done when

- Integration tests against real Postgres cover each refusal of §4, a
  template that turned Marketing after it was registered, that a
  workspace cannot use another's template, the event, and a late failure.
- Sending one intent twice at once sends one message. Race a callback with
  the send response and replay it after a lost response. Verify one event,
  no duplicate wake, and no automatic resend.
- Live: a job in a demo workspace sends an approved template with buttons to a
  phone that never wrote to the number, the reply reaches the agent, and the agent knows
  what the person is answering.
