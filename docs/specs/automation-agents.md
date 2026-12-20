# Agents: the agent at the centre of an automation

**Status** · Work in progress, 2026-12-20. A concept note from a design
discussion with the product owner. Nothing here is built or scheduled: the
owner is in no hurry and wants a use case that needs it first (§8). The open
questions in §9 are not answered. It would change [Jobs](jobs.md),
[Automations](automations.md), [the fenced agent](jobs-agent-fence.md) and
[Voice agents](voice-agents.md).

## 1. Why

Automations began as routines, which were code. Then the code got a model
call for the one step that needed judgement. With each new automation the
model did more of the work, and the code around it did less. The
consultation follow-up is now a fenced agent with a few lines of code in
front of it.

People also find it easier to think about an agent with a role than about
an automation with a trigger. "The service agent follows up on Dana" is
clearer than "the follow-up automation has a job for Dana".

So turn the model around. Today a plan is code, and the code calls the
agent. Here the **agent** is the main thing, and code is one of its tools.

## 2. The idea on one page

A person builds an agent in chat, gives it tools and hands it work.

```text
Agent         a role: playbook, tools, permissions, triggers
  Assignment  the agent working on one subject, such as "follow up on Dana"
    Run       one short visit to an assignment
```

| What I ask for                                    | What Retainer keeps                             |
| ------------------------------------------------- | ----------------------------------------------- |
| "Build a service agent that gets patients booked" | An agent                                        |
| "Follow up on Dana"                               | An assignment for Dana under that agent         |
| "Do that for every patient we move to Consulted"  | A trigger on the agent, one assignment each     |
| Dana replies by email four days later             | A run of Dana's assignment                      |

An agent has a name and a role, and no avatar. One agent can own a whole
customer journey, such as reception, follow-up and reminders, where today
those are separate automations.

## 3. The three parts

### 3.1 Agent

An agent is defined by four things:

- **Playbook.** Its instructions in plain words: what it is for, how it
  works, when it stops.
- **Tools.** What it can do: read and write records, send email and
  WhatsApp, book, place calls. A tool may run a script when a step must be
  exact. The person never needs to know which tools do.
- **Permissions.** What it may touch, approved once for the agent. This is
  today's grant and fence.
- **Triggers.** Standing rules that create assignments or wake them, such
  as "when a patient moves to Consulted".

### 3.2 Assignment

An assignment is an agent plus a subject, usually one record. It always
belongs to one agent, because the agent carries the playbook, tools and
permissions it runs on.

- It is created by a trigger or by hand, most often by telling the agent
  "follow up on Dana" in chat.
- It lasts minutes or months and holds everything that lasts: its state,
  its inbox, its timer and its counts against the agent's limits.
- A one-off task is an assignment with one run.
- Work about no single record, such as a weekly summary, is an assignment
  with no record.

### 3.3 Run

A run is one wake-up of an assignment. It starts when something arrives,
such as a reply, or when the assignment's timer fires. The agent does its
step, decides what comes next and ends the run.

Nothing in the sequence is fixed in advance. The agent decides "I will
write to her again in four days" and sets the timer itself.

## 4. Limits

- The agent's playbook states the limits and the stop conditions in plain
  words: at most five follow-ups, nothing at night, stop when they opt out.
- The assignment is where they are counted and enforced.
- Hard caps, such as the most runs an assignment may have, sit in the
  engine, so a badly written playbook cannot loop or spam.

## 5. What the person sees

People who use Retainer do not read code, and nothing here asks them to.

- **Building** is a conversation. The person describes the role and gives
  the context, and Retainer builds the agent.
- **The agent's page** shows its playbook, tools, permissions and triggers
  in plain words.
- **Each run is traced** as today, and a person can open it.
- **Everything is logged to the records** as today.

## 6. What changes and what stays

| Today                               | Here                                         |
| ----------------------------------- | -------------------------------------------- |
| Plan: code that calls the agent     | Agent: a playbook with tools, code is a tool |
| Job: one per record and plan        | Assignment: one per record and agent         |
| Run                                 | Run                                          |
| Trigger on a plan                   | Trigger on an agent                          |
| Voice, kept out of sight            | One channel of an agent                      |
| One plan does one kind of work      | One agent can do several                     |

The engine stays: the states, routing, inbox, timers, slots, the fence and
the authority check at each run. The top entity and the authoring change.

Two earlier decisions are reversed:

- [jobs.md](jobs.md) §2, 2026-12-09: "A plan is always code, and the code
  calls the agent."
- [automations.md](automations.md) §1, 2026-12-13: "Voice agent" stops
  being something people see or manage.

The cost: the cheap, exact code paths stop being the default, so runs lean
more on the model. Script tools are the way to keep a step exact.

## 7. Voice

Any agent can be given voice as a channel, like email or WhatsApp. Turning
it on adds a number, a greeting and voice settings to the agent.

- **A call is live.** A run is a short wake-up, and a call happens in real
  time. So a call runs in a live mode with a narrower set of tools: look up
  the record, check free times, book, hand over to a person, end the call.
  It is close to an agent inside the agent.
- **The call reports back.** When it ends, what was said and agreed goes to
  the assignment, and the main agent stays in charge of the journey.
- **An agent can be voice only.** A receptionist is the same kind of agent
  with only the voice channel on. Each caller can still get an assignment,
  so a repeat caller finds last time's history.

None of this is defined yet. The live mode and its tools need their own
design (§9, question 3).

## 8. How close this is to today, and when to build it

It is close. Today's model already does much of this:

- A plan can be "nothing but an agent call" ([jobs.md](jobs.md) §9.1).
- The agent already decides its own next look. Its answer carries the
  ending and the time and reason for the timer (jobs.md §7 and §9.1). "Ping
  her again in four days" is not a gap.
- The fenced agent already sends, books and writes itself.

What today's model does not do well:

- **Two plans, one person.** When Dana writes, the jobs of both plans wake
  (jobs.md §12 lists it as a case that bends).
- **One worker, several kinds of work.** Follow-up, reminders and reception
  are separate plans joined loosely, each with its own approval.
- **Several channels in one role.** A voice is a separate definition beside
  the plan, not something the same agent does.

So this is a reframe more than a rebuild. Build it when a real use case
hits one of those three. Until then the spec stays a proposal.

## 9. Open questions

1. **Two agents, one person.** If two agents each hold an assignment for
   Dana, she may be contacted twice. Should one agent own a person's whole
   journey, or is there a rule between agents?
2. **Names.** "Agent" already means the chat assistant, an outside agent
   connected over MCP ([Agent view](agent-view.md)) and a voice agent.
   Proposed: the chat one becomes "Assistant". Is the middle level an
   "assignment" or still a "job"?
3. **Voice.** How does the live mode work (§7): what tools it has, how the
   call reports back to the assignment, and how a voice-only agent is set
   up? Does this reverse the 2026-12-13 decision in full?
4. **The builder.** How does a chat turn into a playbook, tools,
   permissions and triggers? What does the person approve, and when?
5. **Script tools.** How is a tool that runs code defined, checked and
   fenced? Who writes it?
6. **Assigning.** Is chat enough for one assignment? Does bulk or
   rule-based assigning need its own screen, or is a trigger enough?
7. **Moving an assignment.** Can it move to another agent, and what
   happens to its state and counts?
8. **Limits.** Which limits are plain words in the playbook, and which are
   settings the engine enforces?
9. **Existing automations.** Retainer has no users, so today's plans,
   jobs and voices are rebuilt, not migrated. In what order, starting from
   the Clinic Demo follow-up?
10. **The first use case.** Which real case shows that today's model bends
    (§8) and is worth building this for?
