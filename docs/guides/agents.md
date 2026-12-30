---
title: Build and run agents
description: Give an agent work over email, follow it, answer its questions and change it.
---

An agent works on assignments by itself. You write its instructions and give it a
mailbox. Each assignment is one piece of work, such as following up with one person.
The agent writes, waits for the reply, for days if it must, and finishes when the goal is met.

Agents are new and off by default. The person who runs your server turns them on with
`RETAINER_AGENTS=true`. They need the same setup as [Jobs](automations.mdx) and the
workspace agent. While they are off, the tools, the guide and the routes below do not exist.

## Ask your agent to build one

Tell Claude, Codex or another connected agent what you want done:

> Follow up with patients the day after a visit. Ask how it went and save the answer.

It reads the `agents` guide, looks at your records and past emails, and asks only about
what it could not find. To build and run agents for you, the connection needs
**Can act for me**, in **Settings → Connections**. Without it, it can only read them.

There is no trial run yet: the emails an assignment sends are real. Make the first
assignment about yourself or a colleague.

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
to the save names the version before, so you can go back. Pause holds everything: nothing is
sent, and what arrives is kept. Archive ends every assignment for good.

## From a script

```sh
retainer guide agents
retainer agent create --file agent.json
retainer agent on <agent>
retainer agent start <agent> --file assignment.json --idempotency-key visit-1
retainer assignment show <assignment>
retainer assignment answer <assignment> <question> --option Yes
retainer assignment actions <assignment>
```

See the [MCP tools](../mcp/tool-reference.md#agents), the [CLI commands](../cli/commands.mdx)
and the [REST routes](../rest-api.md#agents).
