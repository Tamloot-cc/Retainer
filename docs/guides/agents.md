---
title: Build and run agents
description: Build an agent, test it, turn it on, follow its work, answer its questions and change it.
---

An agent works by itself: when someone gives it work, on a schedule, when a record changes, or
when someone writes or calls. It can reach people by email, WhatsApp and phone. Each assignment
is one piece of work, such as following up with one person. The agent acts, waits for the reply,
for days if it must, and finishes when the goal is met.

Agents are new and off by default. The person who runs your server turns them on with
`RETAINER_AGENTS=true`. They need the same setup as [Jobs](automations.mdx) and the
workspace agent. While they are off, the tools, the guide and the routes below do not exist.

## Ask your agent to build one

Tell Claude, Codex or another connected agent what you want done:

> Follow up with patients the day after a visit. Ask how it went and save the answer.

It reads the `agents` guide, looks at your records and past emails, and asks only about
what it could not find. The Assistant in Retainer can do the same: open **Agents** and choose
**New agent**.

A connected agent can read agents, and create, change and test your own drafts. To turn one on
or run it for you, the connection needs **Can act for me**, in **Settings → Connections**.
Without it, your agent gives you a link to the agent's page, where you turn it on yourself.

## Test it

A test runs the agent once on an example: a goal, a record change, one tick of a schedule, an
email, a WhatsApp message or a call that ended. The model, the code and what it reads are real.
Everything it would send or write is checked and held, so nobody is contacted and nothing
changes. A test costs about what one run costs. The agent's page shows what it would have said.

A test ends where the agent would wait for an answer, so it does not show a whole conversation.
Make the first real assignment about yourself or a colleague.

## The agent's page

**Agents** in the sidebar lists the workspace's agents. An agent's page has its assignments, with
those that need someone first, its conversations on every channel, and its setup: when it starts,
how it reaches people, what it may do and its earlier versions. Turn it on, pause it, give it a
task and answer its questions there. Questions for you are also on Home.

## Start it from a record

An agent can put a button on the records of one type, such as **Start follow-up** on a person.
Pressing it opens a box with what the agent will do, and you can change the text before you
start. A record has one live assignment of that button. Press it again while the work is going
and your text can go to the agent as a message.

## The mailbox

An agent has the workspace's Resend Inbox, or no email. A workspace Admin installs the
Resend Inbox extension and chooses its address. Any Editor can then give it to an agent,
and every assignment uses it. It sends to one recipient at a time, without Cc.

Agents cannot use a member's Gmail account yet.

## Follow an assignment

| State | What it means |
| --- | --- |
| Running | A run is due or in progress |
| Waiting | It waits for a reply, a time or a change to a record |
| Needs you | It asked a question, which only the member it asked can answer |
| Done, stopped, expired | It ended. The outcome or the reason says how |

Sometimes the answer to a send is lost, and nobody knows whether the email left. The
assignment then sends that person nothing more. Look in the mailbox, then settle it as
done or not done.

## Change or stop it

A saved change runs at once, and live assignments follow it from their next run. The answer
to the save names the version before, and the page lists earlier versions, so you can go back. To
try a change first, your agent changes and tests a copy, then saves it here. Pause holds everything: nothing is
sent, and what arrives is kept. Archive ends every assignment for good.

## From a script

```sh
retainer guide agents
retainer agent create --file agent.json
retainer agent test <agent> --file sample.json --idempotency-key test-1
retainer agent on <agent>
retainer agent start <agent> --file assignment.json --idempotency-key visit-1
retainer assignments --attention mine
retainer agent conversations <agent>
retainer assignment show <assignment>
retainer assignment answer <assignment> <question> --option Yes
retainer assignment actions <assignment>
```

See the [MCP tools](../mcp/tool-reference.md#agents), the [CLI commands](../cli/commands.mdx)
and the [REST routes](../rest-api.md#agents).

## Reports and team messages

For a scheduled report, tell the agent to call `post_update` with up to 4,000
characters of plain text suitable for everyone in the workspace. Home shows
the latest three. Open an agent’s assignments tab for its earlier reports.
Test runs keep the proposed report private. Read reports with
`list_agent_updates`, `GET /v1/agent-updates`, `client.agentUpdates()` or
`retainer agent updates`. Pass an agent ID to narrow the list.

Editors and admins can link WhatsApp from their signed-in account and text
an agent on its answering number. Reply directly to a message the agent sent you
to guide that assignment. If you text without quoting, a single open question
for you gets your message. With several questions, reply with the number on
the list within 15 minutes. The agent uses your original message. If you have
no open questions, the usual conversation continues.

An exact choice or a clear answer to a free-form question closes it. Requests
and follow-up questions leave it open. After a list, type `Answer 2` to give
the value 2. The answer history in `get_assignment` records the member and
`channel: "whatsapp"`. This gives no access to change the agent’s settings.
A shared customer number or an unverified
sender gets ordinary customer treatment. Email always stays external.
