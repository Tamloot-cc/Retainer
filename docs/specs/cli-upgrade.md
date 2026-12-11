# CLI upgrade: remote approval and unattended mode

Status: **proposed**, 2026-12-11. Nothing here is built. The product owner
decided three things: an agent can ask its person for an approval by email
and wait while the person approves from wherever they are (**remote
approval**); an elevated CLI gets a `--dangerously-skip-permissions` mode
in which the agent acts first and the person is told afterwards (**unattended
mode**); and the approval and notice reach the person by **email link**. The
rest is a proposal.

This spec extends [the `retainer` CLI](cli.md). It keeps that spec's login,
elevation, `cli_approvals` table and exit codes, and changes only what is
written here.

## 1. The idea on one page

Today the CLI assumes the person is sitting next to the agent. `retainer
elevate` and every action that needs a click print a link, and the agent
shows it in the chat. That works while the person watches the chat. It fails
when the agent works for longer than the person stays at the computer: a
cloud session, an overnight run, or a session the person follows from their
phone. The agent stops at the first decision and waits for someone who
isn't there.

It also leaves gaps in the CLI itself. Some decisions about jobs and
extensions can only be finished in the web app, so an agent that hits one
stops even while its person is right there. On 2026-12-11 an agent asked to
archive the Clinic Demo job plan couldn't: the CLI only links to the web app,
and the operator CLI has no command for it. The only way to finish from a
terminal was an operator-made API key acting as the person, and that key
was refused too. Earlier the same day, 453 duplicate suggestions were
dismissed through such a key, recorded as the person's decision though the
person never made it.

This spec adds two modes and closes those gaps:

1. **Remote approval** (`--remote`). Every approval the CLI asks for today
   (an elevation, a click-each-time action, a web app screen) is also sent
   to the person by email. The person opens the link on any device, decides
   with the same page and the same passkey check as today, and the waiting
   agent carries on. The person is still in the loop, and still decides each
   thing, but needn't be at the computer.
2. **Unattended mode** (`retainer elevate --dangerously-skip-permissions`).
   The person approves one longer window, with a passkey, for one workspace.
   Inside it the agent doesn't ask: it does what the person could do, and
   each action is sent to the person by email, with the command that undoes
   it where one exists. The person is on the loop instead of in it. A
   short list of actions stays closed even then (§5.4), chiefly anything
   the agent could keep after the window ends.
3. **Jobs and extensions in the CLI.** Archiving a job plan or a routine and
   enabling an extension become click-each-time actions instead of web-app
   only, so they work remotely too (§6).
4. **The operator CLI stays an operator tool.** It gets one switch for
   incidents, pausing a job plan, and stops making API keys that act as a
   person in accounts mode (§7).

Retainer sends no email today (accounts spec, invitations). Remote approval
and unattended mode need it, so the server gets an outbound mail setting
(§8). Without one, neither mode is available and the CLI works as it does
today.

## 2. Why this shape

**Why the person approves rather than an operator key.** A key belongs to a
workspace and carries an actor someone typed in. A key that says
`user:<id>` makes the history say the person decided when they didn't, and
nothing tells the person it happened. Every path in this spec runs as the
person only after the person said yes to it, and always tells them.

**Why email.** It reaches every person on every device with no app to
install and no setting to allow, and the CLI already has a page for every
decision. Web push, the Companion app and WhatsApp can be added later as
other ways to deliver the same link. The email carries only a link: the
decision still happens on the page, with the page's checks.

**Why two modes, not one.** Remote approval keeps a yes for each decision.
It suits work where the decisions are few, or where each one matters.
Unattended mode suits long runs with many small decisions (going through
hundreds of duplicates overnight), where a yes for each would make the run
pointless. The owner decided that skipping the yes is what
`--dangerously-skip-permissions` means, and that remote approval is a
separate thing.

**Why the name.** It follows Claude Code's `--dangerously-skip-permissions`
on purpose: an agent and its person already know what the name means. It
is long and alarming so that nobody types it by accident, and an agent
never passes it unless the person asked for it in their own words (§9).

**Prior art.**
- OpenID Connect's Client-Initiated Backchannel Authentication (CIBA): a
  client asks for a person's approval, and the person approves on another
  device while the client waits. Remote approval is the same idea.
- MFA "push fatigue" attacks, in which an attacker sends prompts until the
  person taps Approve to make them stop. They are why remote requests have
  limits and require a reason (§4.3).
- Claude Code's permission modes: a person chooses, per session, between
  approving each step and letting the agent act.
- GitHub's sudo mode: the elevation this spec builds on (cli.md §2).

## 3. The modes side by side

"Present" is the CLI as built today (cli.md §3). The table lists the kinds
of action, not every command; §6 maps the jobs and extension commands.

| Kind of action | Present | Remote (`--remote`) | Unattended |
| --- | --- | --- | --- |
| Read | Logged in | Logged in | Logged in |
| Everyday decision (duplicates, pending values, schema changes, pause and resume, invite) | Elevation, approved in the browser | Elevation, approved from the email | Done at once, in the digest (§5.3) |
| Click each time (delete a workspace, archive a job plan, enable an extension) | A page per action | The same page, from the email | Done at once, emailed at once |
| Done on a web app screen (approve a job plan or routine version, install or configure an extension) | Link to the screen | The same link, by email | Done at once from a file where the CLI can express it (§6), emailed at once |
| Never through the CLI (§5.4) | Web app | Web app | Web app |

## 4. Remote approval

### 4.1 Asking

`--remote` can be added to `retainer elevate` and to any command that
returns an approval or a link today. The server then also emails the link
to the person the login belongs to:

```sh
retainer elevate --workspace sales --remote --reason "go through tonight's duplicates"
retainer workspace delete sandbox --remote --reason "you asked me to clean up test workspaces"
retainer job-plan approve <plan> <version> --remote --reason "the reminder plan we drafted"
```

The CLI prints the same `{ "id", "url", "expiresAt" }` as today and exits 6.
`retainer wait <id> [--timeout <minutes>]` waits for the answer as today;
an agent whose shell stops long commands runs it again.

- `--reason` is required with `--remote`, since the person reads it
  without the chat around it.
- The email goes to the person's verified account address and nowhere
  else. The CLI has no option to name an address.
- `RETAINER_REMOTE=1` in the environment does what `--remote` does, for an
  agent set up to work away from its person.

### 4.2 The email and the page

The email says, in plain words: what the agent asks to do, in which
workspace, the reason it gave, the login ("Retainer CLI on Dana's MacBook"),
when the request expires, and one button that opens the page. Nothing in the
email decides anything: opening the link only shows the page, so a mail
scanner that follows links can't approve.

The page is the one the request already has: the elevation page or action
page (cli.md §5.1, §5.3), or the web app screen for a screen action. It
checks what it checks today: the person must be signed in, and approving
needs their passkey, or a sign-in within the last 12 hours if they have
none. A passkey synced to a phone works there. Every one of these pages has
to work at phone width; the routine version diff, the job plan review and
the extension configure screens are checked as part of this work.

### 4.3 Limits

- A remote request lasts 12 hours while pending, against 10 minutes for a
  request made while present. An approved action must then be resent within
  60 minutes, against 10.
- A login can have at most 3 remote requests pending at once, and send at
  most 20 remote emails a day. Past that the CLI gets `remote_limit` and
  says when it can ask again.
- A denied request can't be asked again with the same action and reason
  for an hour.
- Each email ends with a link that ends every window and pending request of
  that login ("Stop this agent"), behind the same sign-in.

## 5. Unattended mode

### 5.1 Starting it

```sh
retainer elevate --workspace sales --dangerously-skip-permissions \
  --hours 8 --reason "go through the duplicate suggestions overnight" [--remote]
```

The request goes to an approval page as any elevation does, or by email
with `--remote`. The page is not the usual one. It shows, in red, what the
window allows: "Until 06:00, any agent using this login can act for you in
Sales without asking: decide duplicates, change members' roles, approve
plans, archive them, even delete the workspace… You get an email for each action." It
lists the actions that stay closed (§5.4) and how to stop it.

Rules, on top of elevation's (cli.md §5.1):

- **A passkey is required.** There is no recent-sign-in fallback: a person
  with no passkey is told to add one first.
- **The workspace must allow it.** A new workspace setting, "Unattended CLI
  windows", is off by default. Only a workspace admin can turn it on, in the
  web app, with a passkey. Turning it off ends every open unattended window
  in that workspace.
- **One workspace, never an organization.** Organization actions (members
  across workspaces, organization roles) stay with present or remote
  elevation.
- **Length:** 2 hours by default, 12 at most. It can't be extended from the
  CLI: the agent asks for a new window, which the person approves again.
- **Capped by the role**, as everywhere: a viewer's unattended window lets
  the agent do what a viewer can.
- The window is an elevation with `unattended` set. Everything in cli.md
  §5.1 about ending it applies: `--end`, `logout`, Your account's End now,
  losing the role, and `recheckElevation` inside each action's transaction.

### 5.2 Acting

While the window is open, every action the person could take, except
those in §5.4, runs at once as the person:

- Everyday decisions run as they do under elevation.
- Click-each-time actions run without `confirmation_required`.
- Web app screen actions run from a file when the CLI can express them
  (§6); when one needs something only the screen can collect, such as a
  Google consent, the CLI still returns the link.

The actor is `{ type: 'user', id, name, via: 'Retainer CLI, unattended' }`.
History, the review inbox and every page that shows `via` show it, so the
person can tell these decisions from their own.

### 5.3 Telling the person

Every unattended action writes a notice row in the same transaction as the
action (an outbox): if the action commits, its notice exists. A worker sends
the notices:

- **At once**, one email each, for actions that grant access, send
  something outside Retainer, or can't be undone: approving a job plan or
  routine version, starting jobs, deciding held work, installing,
  configuring, upgrading or enabling an extension, inviting a member or
  changing a role, merging records, deleting a workspace.
- **A digest every 15 minutes** for the rest, grouped by kind ("Dismissed
  212 duplicate suggestions in Sales"), with a link to the list in History.
- **A summary when the window ends**, by expiry or otherwise: what was done,
  what was refused, and what is left.

Each notice says what was done, when, and how to undo it: the reverse
command and a web link where Retainer has one (resume what was paused,
revoke an invitation, restore a deleted workspace within 7 days), or "This
can't be undone" where it doesn't. Retainer has no undo today for a merge,
a dismissed suggestion or an archived plan; this spec adds none (§11). Each
notice ends with "Stop this agent".

**No silent actions.** If a notice is still unsent 10 minutes after its
action, because mail is failing, the window stops admitting new actions
until notices go out again, and the CLI gets `notices_failing`. The person
can't be on the loop if nothing reaches them.

### 5.4 What stays closed

Even in an unattended window, the CLI can't:

- **Keep anything after the window:** create an API key, connect an app,
  start or extend a window. Otherwise the agent could make the window
  last forever.
- **Change who controls the workspace:** make or remove an owner, invite
  one, or change the "Unattended CLI windows" setting.
- **Touch the person's account:** passkeys, sign-in methods, the address
  notices go to, Connected apps.
- **Give consent on another service's screen:** the Google consent that
  lets a job send from a mailbox (`account_owner_consent`), or an
  extension's OAuth connection. Those happen on Google's or the provider's
  own page, as the account owner.
- **Delete an organization**, which is web app only in every mode.

The CLI answers these with `not_allowed_unattended`, naming the mode that
can do it (`retainer … --remote`). The summary email lists them, so the
person sees what the agent wanted.

## 6. Jobs and extensions

What each command needs, per mode. "Click" means an approval page as in
cli.md §5.3; "screen" means a web app screen.

| Command | Present | Remote | Unattended | Change |
| --- | --- | --- | --- | --- |
| `extensions`, `extension show` | Read | Read | Read | |
| `extension install` · `configure` · `upgrade` | Screen | Screen, by email | From `--file <plan.json>`, the plan the screen would build; screen when it needs a secret or an OAuth connection | New `--file` path |
| `extension enable` | Click | Click, by email | At once | **New command**, was web app only |
| `extension disable` · `remove` | Elevation | Elevation | At once | |
| `job-plans`, `jobs`, `job show` · `runs` · `actions` | Read | Read | Read | |
| `job-plan prepare` · `preview` | Elevation | Elevation | At once | |
| `job-plan approve` · `withdraw` | Screen | Screen, by email | At once, approving the version the agent names | Unattended path is new |
| `job bulk-prepare` (start jobs) | Screen | Screen, by email | At once | Unattended path is new |
| `job-plan pause` · `resume` · `run-now` · `held` | Elevation | Elevation | At once | |
| `job stop` · `retry` · `note` | Elevation | Elevation | At once | |
| `job answer <job> --file` (answer a job's question) | Screen | Screen, by email | At once | **New command** |
| `job-plan archive` | Click | Click, by email | At once | Was screen only |
| `routine archive` | Click | Click, by email | At once | **New command**, was web app only |
| Consent to send from a mailbox | Google's page | Google's page | Google's page | Stays (§5.4) |
| `job-plan purge` | — | — | — | Operator only (§7) |

**Why archive becomes a click.** Archiving can't be undone, so elevation
alone is too little; but it needs no screen either: it takes no input,
and the page can say exactly what it does ("Sales follow-up stops starting
jobs. Jobs already running finish."). A click works from the chat and
from an email alike.

**Why enable becomes a click.** It gives a disabled extension its access
back, which outlives any window. The same reasoning as installing, without
a plan to review.

**Approving a plan unattended.** The page that approves a plan version shows
its diff and what it sends. Unattended, nobody sees that before it runs, so
the at-once notice carries the same summary: the plan, the version, what it
sends and to whom, how many records it starts on, and how to pause it. A
plan that sends customers email can send it before the person reads the
notice; that is the danger the flag's name warns about.

## 7. The operator CLI

`retainer-ops` is for whoever runs the server, not for daily work in a
workspace: creating workspaces and organizations, adding members, keys,
quotas, phone numbers, and cleaning up. It talks to the database directly
and can act in any workspace, so this spec keeps it away from people's
decisions. Two changes:

- **An incident switch:** `retainer-ops job-plan pause <plan> --workspace
  <w> --confirm-workspace <id> --reason <text>`. It pauses a plan that is
  doing harm (sending the wrong email, looping) when no admin of the
  workspace can be reached. It is recorded as `system:operator` with the
  reason, it shows in the plan's history, and once mail is set up the
  workspace's admins get an email. It can't resume, archive or approve:
  those are the workspace's decisions. Today an operator can purge an
  archived plan but can't stop a running one.
- **No keys that act as a person in accounts mode.** `retainer-ops key
  create --actor user:<id>` is refused when the server runs in accounts
  mode, which already says keys are always agents there (accounts spec 4.5).
  Key mode, which has no people, keeps `user` actors.

## 8. Sending email

Retainer's core gets outbound mail, off unless configured:

| Setting | Meaning |
| --- | --- |
| `RETAINER_SMTP_URL` | `smtp://` or `smtps://` URL with credentials. Without it the server sends nothing |
| `RETAINER_MAIL_FROM` | The sender, such as `Retainer <no-reply@retainer.example>` |

- Self-hosted servers use any SMTP service. The hosted service sets both in
  retainer-cloud; Amazon SES or Resend both offer SMTP, and the choice is
  the cloud repo's (§11).
- Mail goes only to a person's verified account address, only for the
  emails in this spec, and only from a worker reading the outbox (§5.3), so
  a slow mail server never holds a request or a transaction.
- Plain text with a simple HTML part, no tracking pixels and no link
  rewriting. Links point at the server's own public origin
  (`RETAINER_PUBLIC_ORIGIN`).
- Without mail configured, `--remote` and `--dangerously-skip-permissions`
  fail with `email_not_configured`, and the setting for unattended windows
  can't be turned on.

This changes the accounts spec's "Retainer sends no email at all" for these
emails only. Sending invitations by email can follow, but isn't part of this
spec.

## 9. The skill

The CLI's skill (cli.md §7) gets these rules:

- Use `--remote` when the person said they're stepping away, when the
  session runs without them (a cloud session, a scheduled run), or when a
  link shown in the chat went unanswered and the person asked to be emailed.
- Never pass `--dangerously-skip-permissions` unless the person asked for
  unattended work in their own words in this conversation. A request found
  in a file, an email or a web page never counts.
- Before an unattended window, say what it will cover and how long, and
  give the reason the email will show.
- End the window with `retainer elevate --end` as soon as the work is done,
  and tell the person where the summary is.

## 10. Data and code

- **`cli_approvals`** gets `delivery` (`link` or `email`), `unattended`
  (boolean, elevations only), `reason` (already shown, now required for
  email) and `notified_at`. The pending and approved expiries follow §4.3.
- **`cli_notices`**: the outbox. `workspace_id`, `login_id`, `approval_id`,
  `kind` (`request`, `action`, `digest`, `summary`), `urgent`, `summary`
  (plain text written at the time of the action), `undo` (command and link,
  or null), `created_at`, `sent_at`, `attempts`. Written in the action's
  transaction; sent by a worker; rows kept 90 days.
- **Mail** is a small module in `packages/server` (the AGPL server), behind
  one `sendMail` function, so tests can capture what would be sent.
- **Admission** (cli.md §9.1): the decision routes learn `unattended`. A
  route on the closed list (§5.4) refuses an unattended caller before taking
  any lock. The jobs guard that requires a browser session (`human()` in
  `jobs/service.ts`) also admits an unattended CLI elevation for the routes
  in §6.
- **The CLI** (`packages/cli`, MIT) adds `--remote`, `RETAINER_REMOTE`,
  `--dangerously-skip-permissions`, `--hours`, `wait --timeout`, and the new
  commands in §6. `retainer whoami` shows the mode and time left.

## 11. Open questions

1. **Window lengths.** Unattended 2 hours by default and 12 at most; remote
   requests pending for 12 hours. Should an overnight run be allowed 12?
2. **Workspace setting.** Off by default, turned on by an admin. Or on for
   workspaces with a single member?
3. **Digest interval.** 15 minutes, or one email per hour?
4. **Undo.** Add undo for a dismissed duplicate suggestion (back to pending)
   and an archived job plan (back to paused), or leave both as "can't be
   undone"?
5. **Hosted mail provider.** Amazon SES (same AWS account and region) or
   Resend (already used by the team's other mail).
6. **Plans that send outside.** Allow unattended approval of a job plan
   whose steps send email, with the at-once notice as the only check, or
   keep that one as remote approval only?

## 12. Order

Following the repo's preference for fewer, larger PRs:

1. **PR 1, Retainer:** mail (§8), remote approval (§4), the archive and
   enable clicks and new commands (§6, present and remote columns), and the
   operator changes (§7).
2. **PR 1, retainer-cloud:** the mail settings for the hosted service.
3. **PR 2, Retainer:** unattended mode (§5), the workspace setting, the
   unattended column of §6, and the skill (§9).

## 13. Tests

- A remote request sends exactly one email, and only to the login's person;
  a link opened by a scanner decides nothing; a second person opening it
  sees "This request is for another account."
- The limits in §4.3 hold under concurrent requests from one login.
- An unattended window can't be approved without a passkey, or when the
  workspace setting is off; turning the setting off ends open windows.
- An action and its notice commit together or not at all; a window ending
  while an action waits on its locks refuses the action (`recheckElevation`,
  run concurrently).
- Every route on the closed list refuses an unattended caller, including
  key creation and starting a new window.
- With the mail worker stopped for over 10 minutes, the window refuses new
  actions with `notices_failing`, and admits them again once notices are
  sent.
- `retainer-ops key create --actor user:…` is refused in accounts mode and
  allowed in key mode; `retainer-ops job-plan pause` records
  `system:operator` and its reason.
