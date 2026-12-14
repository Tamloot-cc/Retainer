# WhatsApp templates from Jobs: spec

Status: **proposed** 2026-12-14. High level: what it does and what it must
hold, not how it is built.

A voice agent's number answers WhatsApp messages, but only within 24 hours of
the person's last message. Outside that window WhatsApp allows one thing: a
template Meta approved. This lets a [job](jobs.md) send one, to confirm a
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
- The message is on the timeline, so the agent that answers a reply knows
  what was said.

The workspace agent sends by preparing a job for a person to approve, as it
does for a call. A button on a record is a plan with a record action.

## 2. Templates

**Written in Twilio.** The operator creates each one in Twilio's Content
Template Builder or Content API and submits it for WhatsApp approval, which
usually takes minutes. A submitted template cannot be edited: new wording is a
new template.

**Registered to a workspace** by the operator:

```
retainer-ops whatsapp template add <HX…> --workspace <slug|id>
retainer-ops whatsapp template remove <HX…> --workspace <slug|id>
retainer-ops whatsapp template list [--workspace <slug|id>]
```

`add` reads the name, language, category, text, variables and status from
Twilio. It accepts only an **approved Utility** template. A hosted
deployment has one Twilio account for every workspace, so a workspace sees
and sends only the templates registered to it.

**Rich templates.** Version 1 sends text with an optional header, footer and
buttons: quick replies, up to two links and a phone number
(`whatsapp/card` and the simpler Twilio types). A link's address may end in a
variable. Tapping a quick reply sends its text back as a message.

## 3. What a plan is allowed

The plan's grant gains `messages: { numberId, templates }`.

- **The number** is assigned to the workspace, takes WhatsApp, and has a
  voice agent attached with a published version. So every reply has someone to
  answer it.
- **The templates** are registered ones.
- **The review** shows both, with each template's text: "Send WhatsApp
  *Appointment booked* from +972…".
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

- **Whom:** a record the plan may read, with a number in a field the number's
  agent matches, as for a call. A raw number is refused.
- **Variables:** every variable of the template, as one line of text each.
  The job writes no other text.
- **A send like any other.** Job scope, `maxSends`, `stopWhen`,
  `sendGapHours`, Unknown outcomes and authorized resends apply unchanged. A
  dry run sends nothing.
- **At most once.** The action is committed before Twilio is asked. A lost
  answer leaves it Unknown and it is not sent again.
- **Refused** when the template is no longer registered or no longer an
  approved Utility one, the number no longer takes WhatsApp or has no
  published agent, or the record has no number or several. Meta can pause a
  template or make it Marketing after it was registered, so `add`'s check is
  not enough.

Retainer enforces no sending hours, as for calls. The plan picks a sensible
one, and the guide says so.

## 5. After sending

**The job.** Its page shows the message among its actions, with its delivery
status.

**The timeline.** An accepted message becomes one event of the agent's event
type, with the person as participant, the job's focus record in `about`, and
the filled-in text as its summary.

**Replies.** A reply opens WhatsApp's 24-hour window, and the number's agent
answers it as it answers any message. The send is among the recent events of
the agent's brief, so "yes" or "can we move it?" has a subject. What the
agent may then change is set by its published actions.

**Delivery.** Twilio can accept a message and fail it later: no WhatsApp on
the number, the person blocked the business, a paused template. Twilio calls
a message `sent` before WhatsApp delivers it, and it can still fail minutes
later, so `sent` is not delivery. A signed
status callback records it on the event and wakes the job with the reason. A
failed message is not sent again by itself.

## 6. Consent

Meta requires that a person agreed to get messages from the business, and
judges the sender by how people react. As for calls, Retainer keeps no
consent field: the workspace is responsible, and a plan's `stopWhen` can name
a do-not-contact field.

## 7. Hosted

The API and the extensions function have no route to Twilio, so sends go
through `customer-egress`, as WhatsApp replies and calls do. The status
callback is on the API. `retainer-cloud` changes to match.

## 8. Not in version 1

| Later                                     | Until then                                      |
| ----------------------------------------- | ----------------------------------------------- |
| A reply wakes the job                     | The agent records the answer on the record      |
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
- Sending one intent twice at once sends one message.
- Live: a job in a demo workspace sends an approved template with buttons to a
  phone that never wrote to the number, the reply reaches the agent, and the agent knows
  what the person is answering.
