# Retainer plugin for Claude Code

Connects Claude Code to [Retainer](https://github.com/Tamloot-cc/Retainer),
the memory of your CRM, and keeps it up to date from your chats. When you tell
Claude something your CRM should remember (a renewal date, a new contact's
role, a promise you made a customer), Claude logs it to Retainer on its own,
citing the chat.

## Install

You need a Retainer account, and Node.js 20 or later for the check that
runs after each turn. On Windows, the check also needs Git for Windows,
whose shell runs it. In Claude Code:

```
/plugin marketplace add Tamloot-cc/Retainer
/plugin install retainer@retainer
```

Then run `/mcp`, pick `plugin:retainer:retainer` and sign in. Claude opens
Retainer in your browser, where you pick the workspace Claude may use.

The plugin connects to the hosted service at `retainer.tamloot.cc`. For your
own server, set `RETAINER_URL` (for example `https://retainer.example.com`)
before starting Claude Code. Your server must run in
[accounts mode](../../docs/self-hosting.md#accounts-mode) for the sign-in to
work.

## Build and manage Automations

With a Retainer 3 server, ask Claude to read the Automations guide and find
the right workspace and existing setup. Claude can prepare reception and Job
follow-up, or review the impact of pausing or retiring a component. When you trust Claude Code to present your automation decisions, opt in when connecting it. A client supporting the latest MCP form protocol can ask you directly; otherwise open the returned link in Retainer. Your same-member
OAuth connection can recover the saved request in Codex or Retainer Chat.

### Fewer permission prompts

Run `/retainer read-permissions` to see specific read-only MCP tool names you
can allow using Claude Code's `/permissions` or your user settings. The plugin
only suggests rules. Review them before allowing them; automation decisions,
other writes and new-power changes retain their approval prompts.

## What it adds

- **The Retainer MCP server**, with every Retainer tool, its guides and its
  prompts. Use `upsert_records` to save several records in one call and check
  the result for each record.
- **A check after every turn.** When Claude finishes a turn, a Stop hook
  checks it in the background, so it never slows you down. It skips turns
  that already used Retainer, short turns, slash commands and turns you
  didn't start (background tasks, messages from other sessions or
  subagents, `/loop` wake-ups). For the rest, it asks Claude Haiku,
  through your own Claude Code sign-in, whether the turn holds something your CRM should keep. If it
  does, Claude wakes up and follows the server's `log_from_chat` guide.
- **Your memory from the start.** When a session starts, the plugin reads
  Retainer's workspace memory and your private memory (`get_context` with
  `workspace` and `me`) and adds them to Claude's system prompt, so Claude
  knows them without asking. The first request waits up to 8 seconds for
  them; if Retainer is slow or signed out, Claude starts without them and
  can still read them with `get_context`.
- **An indicator under the prompt.** `● retainer` shows in the footer on
  the right of the prompt: pink, as in Retainer's logo, when Retainer is
  connected, yellow `○ retainer · sign in` when it needs you to sign in,
  red when the connection failed. Click it, or run `/retainer`, to open
  the Retainer pane: its connection, workspace, the memory loaded at the
  start, and the after-turn check's last decisions in this session, with a
  button to sign in or reconnect.
- **`/retainer status`** prints the same in the chat.
- **Retainer in the spinner.** While Claude uses a Retainer tool, the
  spinner says so: `· retainer searching…`, `reading`, `logging`, `saving`.
- **A notice when an update is out.** On your first prompt, a toast tells
  you when a newer version of the plugin is on GitHub. Set
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` to skip the check.

The rules for what to log live on the Retainer server, not in the plugin, so
they improve without a plugin update. To log a chat yourself, pick the
`log_from_chat` prompt from the `/` menu, or ask Claude to "log this to
Retainer".

The check sends the turn's text (your prompt, Claude's replies and the names
of the tools it used), with the end of the turn before it as context, to
Claude Haiku, under your own Claude account. It sends nothing to Retainer:
only Claude's own Retainer calls do that.

The check leans towards waking Claude: a turn it flags but that holds
nothing worth keeping costs one line from Claude saying so, while a turn it
misses is lost.

## Turning it off

- **The check only, everywhere:** set `RETAINER_CRM_HOOK=off` in your shell,
  or in the `env` of `~/.claude/settings.json`.
- **The check only, in one project:** add it to that project's
  `.claude/settings.local.json`:

  ```json
  { "env": { "RETAINER_CRM_HOOK": "off" } }
  ```

- **The whole plugin:** `/plugin disable retainer@retainer`.

## Troubleshooting

Every decision the check makes, and why, goes to `crm-check.log` in
`~/.claude/plugins/data/` (in the folder for this plugin).

The check runs `claude -p` on Claude Code's own sign-in, even in a project
whose environment sets `ANTHROPIC_API_KEY`; it uses that key only when
Claude Code is not signed in. If the sign-in expires, Claude tells you once a day
to run `claude auth login` until you do. If the check fails three turns in
a row in one session for any other reason, Claude tells you, at most once
a day, where to find the log. Once the log passes a megabyte, it moves to
`crm-check.log.1`, replacing the one before.

## License

MIT
