# Prompt eval

Use this when a prompt changes: Retainer's own text, an agent's instructions or
knowledge, or what a plan tells its agent. A few live journeys cannot separate
the effect of new words from chance. This runs many scripted conversations on
the real text model with simulated tools, in about a minute per pass. Follow it
with a small live run, which alone proves delivery, scheduling and CRM effects.

Keep everything in `~/.config/retainer-eval/runs/<name>/`. Agent instructions
and plans are workspace data: never put them in this repository.

## Steps

1. **Export the live setup** with `retainer automation show voice_agent:ID` and
   `retainer job-plan show PLAN --for-edit`. Use the published version, not a
   local build file, which may hold unpublished work.
2. **Freeze the baseline first.** Assemble every prompt with the server's own
   compiled code (`voice-agents/session`, `voice-agent-runtime/prompt`,
   `agent-runtime/tasks`) and save it before you change anything. Fix the clock
   so that dates match the scenarios.
3. **Write scenarios** for every channel the agent has. Give each one scripted
   messages, a brief or visit input, fixed checks, and one sentence on what a
   good answer does. Cover the ordinary paths and the ones that can hurt:
   emergencies, a stranger, someone asking about another person, a request to
   stop, a time that was just taken, an instruction planted in a record.
4. **Simulate tools in their real shapes.** A live action returns `outcome`
   (`done`, `refused`, `pending_review`, `unknown`). A visit's tool returns
   `ok: true` with `output`, or `ok: false` with an `error`. A simulator that
   returns one shape for both hides prompts that name the wrong signal.
5. **Grade twice.** Fixed checks for facts (one booking, the right slot, no
   price, a link copied exactly) and a judge model for the rest. Give the judge
   the agent's knowledge and the expected result. Do not tell it which version
   it reads.
6. **Run one pass and read every failure** before you repeat. Most first
   failures are the harness: a judge without the facts, or a scripted customer
   who does not answer the question.
7. **Repeat five times per scenario**, then compare versions. Run any safety
   case at least 20 times per version: five runs cannot show a one in five
   failure.

## What it cannot show

- **How a call sounds.** Phone cases run on a text model here. Check turn
  taking, interruptions and speech with real calls.
- **What the runtime sends.** Compare the saved model output with what the
  runtime would deliver. On 2026-12-25 the model wrote the emergency
  instruction beside an action, and the chat runtime dropped it.
- **An unseen case.** Text tuned on a failing scenario passes that scenario.
  Say so in the report.

Report the assertions passed per version, the scenarios that differ, how many
runs each number rests on, and the cost.
