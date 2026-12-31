# Self-hosting

Run Retainer as one Docker image with Postgres 18 or later. The image serves REST, MCP, workers, and the optional web app.

## Start it

```sh
git clone https://github.com/Tamloot-cc/Retainer.git
cd Retainer
docker compose -f docker/compose.yml up --build -d
curl localhost:8787/health
# {"status":"ok","version":"…","database":"ok"}
```

On startup, Retainer applies pending migrations, then starts the server. On first boot it creates `Default` and prints its admin API key once.

```sh
docker compose -f docker/compose.yml logs retainer
```

Save the key. It authenticates as `user:admin` with every scope. Retainer stores only its hash.

## Workspaces and API keys

Manage workspaces and keys with the operator CLI inside the container. It connects directly to Postgres. API keys cannot create workspaces or other keys.

```sh
alias retainer-ops='docker compose -f docker/compose.yml exec retainer retainer-ops'

retainer-ops workspace create --name "Acme Clinic" --template clinic
retainer-ops workspace list
retainer-ops key create --workspace acme-clinic \
  --name "Front-desk agent" --actor agent:front-desk --scopes read,write,schema:write
retainer-ops key list --workspace acme-clinic
retainer-ops key revoke <key-id>
```

`key create` prints the key (`rtn_…`) once. Add `--json` to any command for
machine-readable output.

**Give every agent and every person their own key.** The key decides which
workspace a call acts on and who its writes are attributed to.

| Scope          | Allows                                                               |
| -------------- | -------------------------------------------------------------------- |
| `read`         | Reading the schema, records, events, facts, search and context packs |
| `write`        | Creating and updating records, logging events, `remember`, review    |
| `schema:write` | Applying templates and requesting schema changes                     |
| `admin`        | Everything above, plus deciding proposed schema changes              |

The actor type matters as much as the scope:

| Actor type    | Use for                  | Notes                                                                                                                                                                                                                                     |
| ------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user`        | People, and the web app  | Highest precedence. Only users can accept or reject pending values, merge records and dismiss merge suggestions; only a user with `admin` applies destructive schema changes or approves proposed ones.                                   |
| `integration` | Syncs from other systems | Outranks agents, ranks below people.                                                                                                                                                                                                      |
| `agent`       | AI agents                | Cannot silently overwrite a value a person or integration set: a newer agent value waits in review. Destructive schema changes it requests (rename, remove, make required or unique) are proposed, not applied, even with an `admin` key. |
| `system`      | Retainer's own jobs      | Lowest precedence. Not for keys you hand out.                                                                                                                                                                                             |

## Configuration

Set these on the `retainer` service in `docker/compose.yml`, or in `.env`
when running from source.

| Variable                                | Default          | Purpose                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                          | —                | Postgres connection string for the role that owns the tables. Required. Migrations and the CLI use it, and so do the API and workers unless the next variable is set.                                                                                                                                                                                       |
| `RETAINER_RUNTIME_DATABASE_URL`         | —                | Optional. A login as `retainer_app` for the API's and workers' connections, with a password you choose (printable ASCII, no spaces), so a query bug can't act as the table owner. The server sets the password on start; change it here and restart to rotate it.                                                                                           |
| `RETAINER_ROLE`                         | `all`            | `api` (REST, MCP, web app), `worker` (scheduled consolidator), `control` (`/account`, in accounts mode) or `all`. Split them to run each in its own container.                                                                                                                                                                                              |
| `PORT`                                  | `8787`           | HTTP port.                                                                                                                                                                                                                                                                                                                                                  |
| `LOG_LEVEL`                             | `info`           | `debug`, `info`, `warn` or `error`.                                                                                                                                                                                                                                                                                                                         |
| `RETAINER_PUBLIC_ORIGIN`                | —                | The browser-facing origin when TLS ends at a reverse proxy, e.g. `https://retainer.example`. Used for CSRF checks and the session cookie. Forwarded headers are never trusted.                                                                                                                                                                              |
| `RETAINER_PAGES_ORIGIN` | — | The address [Pages](#pages) are served from, on its own hostname, e.g. `https://pages.example`. Unset, pages can be drafted but not previewed, published or opened. |
| `RETAINER_CONSOLIDATE_INTERVAL_MINUTES` | `60`             | How often the consolidator dedupes facts and suggests merges in each workspace.                                                                                                                                                                                                                                                                             |
| `RETAINER_WEB_DIR`                      | set in the image | Directory of the built web app, served at `/app`. Leave unset to serve no web app.                                                                                                                                                                                                                                                                          |
| `RETAINER_DB_POOL_MAX`                  | `10`             | Database connections the API process opens. Lower it when many processes share one database.                                                                                                                                                                                                                                                                |
| `RETAINER_AUTH_SECRET`                  | —                | Turns on [accounts mode](#accounts-mode). At least 32 characters (`openssl rand -hex 32`). Signs people's session cookies, so changing it signs everyone out.                                                                                                                                                                                               |
| `RETAINER_SMTP_URL` | — | SMTP or SMTPS connection URL for CLI approval emails. Set on the accounts service with the sender below. |
| `RETAINER_MAIL_FROM` | — | Sender mailbox for CLI email, such as `Retainer <no-reply@example.org>`. Links use `RETAINER_PUBLIC_ORIGIN`. |
| `RETAINER_GOOGLE_CLIENT_ID`             | —                | Accounts mode: the Google OAuth client people sign in with. Set it with the next one wherever `/account` is served. Google, Microsoft or both.                                                                                                                                                                                                              |
| `RETAINER_GOOGLE_CLIENT_SECRET`         | —                | Accounts mode: that client's secret.                                                                                                                                                                                                                                                                                                                        |
| `RETAINER_MICROSOFT_CLIENT_ID`          | —                | Accounts mode: the Microsoft Entra app people sign in with, for work, school and personal Microsoft accounts. Set it with the next one wherever `/account` is served.                                                                                                                                                                                       |
| `RETAINER_MICROSOFT_CLIENT_SECRET`      | —                | Accounts mode: that app's client secret. Microsoft secrets expire, so replace it before then.                                                                                                                                                                                                                                                               |
| `RETAINER_CONTROL_DATABASE_URL`         | —                | Optional, accounts mode. A login as `retainer_control` for `/account`, with a password you choose, set by the server on start like the runtime login. Without it, `/account` uses the owner's login and switches to `retainer_control`.                                                                                                                     |
| `RETAINER_RATE_LIMIT_PER_MINUTE`        | 600 or none      | Requests a minute each workspace may make to `/v1` and `/mcp`, across all its keys and connected apps; past it the API answers `429` with `Retry-After`. 600 in accounts mode, none in key mode. `0` turns it off.                                                                                                                                          |

## The web app

Open the web app at `http://<host>:8787/app/`. Give each reviewer a personal key with a `user` actor.

```sh
retainer-ops key create --workspace acme-clinic \
  --name "Dana (web)" --actor user:dana --scopes read,write,admin
```

Enter the key once. Retainer keeps it in an HTTP-only, same-site cookie. Use HTTPS beyond localhost so Secure cookies work. Revoking the key ends access immediately.

In [accounts mode](#accounts-mode) people sign in with Google, Microsoft or a
passkey instead, and each workspace has its own address, `/app/w/<slug>/`.

## Pages

[Pages](pages.md) publishes HTML that people outside the workspace open from a
link. It runs code its author wrote, so it needs a hostname of its own, apart
from the app's. Another port on the same hostname isn't enough, because
browsers share cookies between ports.

1. Point a second hostname, such as `pages.example`, at your reverse proxy.
2. Send both hostnames to the same Retainer port and pass the original `Host`
   header. Retainer picks what to serve from it. Give Pages its own
   certificate, and use HTTPS.
3. Leave the paths `/p/`, `/r/` and `/preview/` of that hostname out of your
   proxy's logs. They contain the links themselves.
4. Set both addresses beside the Compose files in `.env`, then restart:

```sh
RETAINER_PUBLIC_ORIGIN=https://retainer.example
RETAINER_PAGES_ORIGIN=https://pages.example
```

```sh
docker compose -f docker/compose.yml up -d
curl -s -o /dev/null -w '%{http_code}\n' https://pages.example/thanks   # 200
curl -s -o /dev/null -w '%{http_code}\n' https://pages.example/app/     # 404
```

Then ask your agent to make the example page in the [Pages guide](pages.md) and
share it. Open the link in another browser and send an answer. It appears under
**Pages** → **Answers** in the web app, and is still there after a restart.

To try it on one computer, open the app at `http://127.0.0.1:8787/app/` and
set `RETAINER_PUBLIC_ORIGIN=http://127.0.0.1:8787` and
`RETAINER_PAGES_ORIGIN=http://localhost:8787`.

Without `RETAINER_PAGES_ORIGIN`, the web app hides **Pages** from the sidebar.
Drafts and answers you already have stay readable, and links stop opening.

## The workspace agent

Add the agent overlay to run workspace chat and `retainer agent chat` in a separate container.

```sh
ANTHROPIC_API_KEY=... \
RETAINER_AGENT_RUNTIME_SECRET=$(openssl rand -hex 32) \
RETAINER_MASTRA_PASSWORD=$(openssl rand -hex 16) \
docker compose -f docker/compose.yml -f docker/compose.agent.yml up -d
```

Save the three values in `.env` beside the Compose files. The agent’s `retainer_mastra` database role reaches only the `mastra` chat schema. It uses the API with the person’s permissions to read and write workspace data. The server proxies chat streams so the app keeps one origin. The agent uses your Anthropic key for model calls, web search, and fetch.

## Voice agent phone lines

Add `docker/compose.voice.yml` alongside `docker/compose.yml` and
`docker/compose.agent.yml`. Set the API's public HTTPS origin in
`RETAINER_PUBLIC_ORIGIN`. Configure the voice overlay with these values:

| Setting                          | Value                                           |
| -------------------------------- | ----------------------------------------------- |
| `RETAINER_VOICE_RUNTIME_SECRET`  | A shared secret of at least 32 characters        |
| `RETAINER_VOICE_PUBLIC_ORIGIN`   | Public HTTPS origin for the voice service       |
| `RETAINER_VOICE_ALLOWED_ORIGINS` | Comma-separated API/web origins for previews    |
| `RETAINER_VOICE_MODEL`           | `openai/gpt-live-1.2`                           |
| `OPENAI_API_KEY`                 | Key used by the voice container                 |
| `RETAINER_TWILIO_ACCOUNT_SID`     | SID of the Twilio account that holds the number |
| `RETAINER_TWILIO_AUTH_TOKEN`      | Auth Token for that account                    |

On the public voice origin, proxy `/browser` and `/twilio` to the voice
container. Preserve the WebSocket upgrade and forward `X-Twilio-Signature`
on `/twilio`. The incoming call webhook goes to the API origin.

Once a workspace editor or admin publishes a voice agent, use Twilio Console to
select a voice-capable number in your account and set **A call comes in**
to **Webhook**, **HTTP POST**, and
`https://retainer.example/voice-agents/hooks/twilio/call`. Substitute
your API's exact public origin. Copy that number's `PN…` SID and its E.164
phone number. Then register the assignment:

```sh
retainer-ops number assign <+E.164> --provider-id <PN-SID> \
  --workspace <workspace-slug>
# Verify the destination workspace shown by the command.
retainer-ops number assign <+E.164> --provider-id <PN-SID> \
  --workspace <workspace-slug> --confirm-workspace <workspace-id>
retainer-ops number list
```

The number then belongs to the workspace. An Admin, or an agent that can act for them, chooses which voice agent answers it, on the voice agent's page or with `set_voice_line`. Add `--agent <agent-id>` to choose one right away. To retire a number, run `retainer-ops number unassign <+E.164>` and update Twilio’s webhook as needed. Active calls can finish. Cap inbound usage per UTC day with `RETAINER_CUSTOMER_DEPLOYMENT_CALL_MINUTES` (default `1200`).

### Calls that jobs place

A published agent with an outbound greeting can also call people when an
approved job asks it to. The settings above are enough: Retainer gives Twilio
the stream and the callback addresses with each call. Proxy these paths on the
API origin too, with `X-Twilio-Signature`:

- `/voice-agents/hooks/twilio/status`
- `/voice-agents/hooks/twilio/detection`

In Twilio Console, under **Voice > Settings > Geo permissions**, allow only the
countries you call. The number must be allowed to place calls.

| Setting                                   | Value                                                       |
| ----------------------------------------- | ----------------------------------------------------------- |
| `RETAINER_CUSTOMER_OUTBOUND_RING_SECONDS` | How long the phone rings. Default `30`                      |
| `RETAINER_CUSTOMER_OUTBOUND_DETECTION`    | `twilio` (default) hangs up on mailboxes Twilio hears, or `off` |

Outbound calls use the same daily minutes and always leave room for people
calling in. Retainer enforces no calling hours. The law on automated calls
where you call is yours to check.

### WhatsApp on a voice agent's number

The same number can take WhatsApp messages and WhatsApp calls. Messages
need the agent overlay (`docker/compose.agent.yml`): the agent container
writes each answer, and the API sends it through Twilio.

1. In Twilio Console, register the number as a WhatsApp sender
   ([Twilio's guide](https://www.twilio.com/docs/whatsapp/self-sign-up)).
   Meta reviews its display name, and you verify the number with a code.
2. On the sender, set the incoming message webhook to **HTTP POST**
   `https://retainer.example/voice-agents/hooks/twilio/message`.
3. For WhatsApp calls, which need a Meta-verified business, point the
   sender's voice configuration at a TwiML app whose request URL is
   `https://retainer.example/voice-agents/hooks/twilio/call`
   ([WhatsApp Business Calling](https://www.twilio.com/docs/voice/whatsapp-business-calling)).
4. Tell Retainer the number now takes WhatsApp:

```sh
retainer-ops number whatsapp <+E.164> --on
```

Retainer answers after you register the assignment. It handles each customer’s messages in order, one at a time. After an hour of inactivity, it logs the conversation as one event with the text and a short summary.

### WhatsApp for agents

With `RETAINER_AGENTS=true`, agents answer and write from an assigned number
that has WhatsApp on, without a voice agent. Follow the steps above, but set
the sender's incoming message webhook to **HTTP POST**
`https://retainer.example/agents/hooks/twilio/message`. A number has one
webhook, so either agents or a voice agent answer its messages.

Set `RETAINER_PUBLIC_ORIGIN` to the HTTPS API origin and proxy that path and
`/agents/hooks/twilio/whatsapp-status`, with its query string and
`X-Twilio-Signature`. Agents can send any template registered with
`retainer-ops whatsapp template add`.

### Phone calls for agents

With `RETAINER_AGENTS=true` and the voice service above running, agents answer
and place calls on an assigned number without a voice agent. In Twilio Console,
set **A call comes in** for the number to **Webhook**, **HTTP POST** and
`https://retainer.example/agents/hooks/twilio/call`. As with messages, either
agents or a voice agent answer a number. Assign it without `--agent`.

Proxy these paths to the API as well, with their query string and
`X-Twilio-Signature`:

- `/agents/hooks/twilio/call`
- `/agents/hooks/twilio/call-status`
- `/agents/hooks/twilio/call-detection`

The ring time, the daily limits on minutes and the places calls may go to are
the ones set above for voice agents.

### WhatsApp templates from Jobs

Create the template in Twilio and wait for WhatsApp to approve it as Utility.
Use the assigned WhatsApp number of a published agent. The plan grants that
sender and the specific workspace template IDs.

```sh
retainer-ops whatsapp template add <HX-SID> --workspace <workspace-slug>
retainer-ops whatsapp template list --workspace <workspace-slug>
retainer-ops whatsapp template remove <HX-SID> --workspace <workspace-slug>
```

Set `RETAINER_PUBLIC_ORIGIN` to the HTTPS API origin. Proxy HTTP POST
`/voice-agents/hooks/twilio/whatsapp-status` with its query string and
`X-Twilio-Signature`. Retainer supplies that callback URL to Twilio for each
send. It confirms initially uncertain sends and records delivery.

### Public web links

A workspace admin can add a web link to a published agent from its page.
Anyone with the link can talk to the agent in the browser, at
`/app/call/<slug>` on your web origin. Each call passes a Cloudflare
Turnstile check first, and each address can start 10 calls a minute.

| Setting                       | Value                                     |
| ----------------------------- | ----------------------------------------- |
| `RETAINER_TURNSTILE_SITE_KEY` | The Turnstile widget's site key           |
| `RETAINER_TURNSTILE_SECRET`   | Its secret key, checked by the API        |

Behind a reverse proxy, set `RETAINER_TRUSTED_PROXY_HOPS` to the number of
proxies that append to `X-Forwarded-For` (usually `1`), so each visitor is
counted on their own address rather than the proxy's.

Add your web origin to `RETAINER_VOICE_ALLOWED_ORIGINS`. If your proxy sets
a Content Security Policy, allow `https://challenges.cloudflare.com`.
Without both Turnstile settings, web links are unavailable.

## Recording meetings

Members can record a meeting in the web app, or upload an audio file, and
the meeting becomes an event with its transcript
([recording spec](specs/recording.md)). Recording needs
[file storage](files.md) (`docker/compose.files.yml`); an admin turns it on
in each workspace's settings.

Without a speech key, you can play and log recordings. Add ElevenLabs to transcribe them.

| Setting                          | Default   | Means                                                                                                                                                   |
| -------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RETAINER_SPEECH_API_KEY`        | —         | An ElevenLabs key with speech to text. Without it, no transcripts.                                                                                      |
| `RETAINER_SPEECH_WEBHOOK_SECRET` | —         | The signing secret of a webhook you register at ElevenLabs for `https://<your origin>/hooks/speech`. Retainer fetches results anyway; the webhook only tells it sooner. |
| `RETAINER_SPEECH_WEBHOOK_ID`     | —         | That webhook's ID, so an account with other webhooks delivers only to Retainer's.                                                                       |
| `RETAINER_SPEECH_SEND`           | `address` | `address` lets ElevenLabs read the audio from a signed address, so `RETAINER_FILE_PUBLIC_ORIGIN` must be reachable from the internet. `bytes` sends the audio itself. |
| `RETAINER_RECORDING_MAX_BYTES`   | 300 MiB   | One recording's limit.                                                                                                                                  |
| `RETAINER_RECORDING_QUOTA_BYTES` | 10 GiB    | Stored audio per workspace, about 350 hours.                                                                                                            |

Transcription runs in the storage worker, which calls the speech route on
the API with a short-lived token it signs. So it also needs the extension
run key pair (`RETAINER_EXTENSION_RUN_PUBLIC_KEY`,
`RETAINER_EXTENSION_RUN_PRIVATE_KEY`) and `RETAINER_PUBLIC_ORIGIN`. Put them
in the `.env` file beside the Compose files with the speech settings above;
`docker/compose.files.yml` passes them to the API and the worker, and points
the worker at the API once a speech key is set. Without them the worker
logs that recordings will not be transcribed and logs them without text.
`retainer-ops org limit --org <org> --transcription-hours <n>` caps the
hours an organization transcribes a month.

**AI notes.** With file storage and transcription configured, set
`RETAINER_MODEL_API_KEY` to enable the notes worker. Set the extension run
key pair and public origin as for transcription. In **Settings → Recording**,
choose a notes field for each event type and whether to create new people.
The worker uses the configured model proxy and defaults to
`claude-sonnet-5-6` (`RETAINER_NOTES_MODEL`). Set
`RETAINER_NOTES_RUNS_PER_DAY` and `RETAINER_NOTES_RUNS_PER_MONTH` to change
the default limits of 500 and 5,000 model attempts per workspace.

### Desktop capture with Recall

Configure `RETAINER_RECALL_API_KEY` and `RETAINER_RECALL_REGION` on the API
and recording worker. The Companion learns the region from
`GET /v1/recordings/config`. The browser sign-in uses accounts mode.
Use separate Recall credentials for each Retainer environment.

In the matching Recall workspace, subscribe to `sdk_upload.complete`,
`sdk_upload.failed` and `sdk_upload.recording_ended` at
`https://<your origin>/hooks/recall`. Set `RETAINER_RECALL_WEBHOOK_SECRET`
on the API to the Svix signing secret. During rotation set
`RETAINER_RECALL_WEBHOOK_PREVIOUS_SECRET` to the outgoing secret. The
worker polls when deliveries are missed.

Recall receives mixed MP3 and participant metadata. Retainer requests
24-hour Recall retention and retries deletion after the audio hand-off or
discard. The copy worker streams through a temporary file for checksum
and duration measurement. The Compose file worker caps its temporary
filesystem at 1,152 MiB, leaving space above the largest supported
recording of 1 GiB.

## Accounts mode

Key mode is the default. In accounts mode, people sign in with Google, Microsoft, or a passkey and get workspace roles. Agents use API keys issued by workspace admins or [connect with a person’s OAuth sign-in](agents.md#connecting-claudes-web-app-over-oauth).

Accounts mode is on when `RETAINER_AUTH_SECRET` is set, together with a Google
OAuth client, a Microsoft Entra app, or both. The sign-in page shows a button
for each one you set up.

**Google.** In the Google Cloud console, create an OAuth client of type "Web
application". Add `https://<your origin>/account/auth/callback/google` as an
authorized redirect URI. While the consent screen is in "Testing", only the
test users you list there can sign in; publish it to let anyone in. Set
`RETAINER_GOOGLE_CLIENT_ID` and `RETAINER_GOOGLE_CLIENT_SECRET`.

**Microsoft.** Work and school accounts from any organization, and personal
accounts such as Outlook.com:

1. In the Microsoft Entra admin center, under Entra ID, App registrations, make
   a new registration. For supported account types, choose any Entra ID tenant
   plus personal Microsoft accounts.
2. Under Authentication, add a Web redirect URI:
   `https://<your origin>/account/auth/callback/microsoft`.
3. Under Token configuration, add the optional claims `email` and `xms_edov` to
   the ID token. If `xms_edov` is not offered there, add it in the Manifest,
   under `optionalClaims.idToken`. Without it, no work account can sign in
   (below).
4. Under Certificates & secrets, create a client secret, and note when it
   expires.
5. Set `RETAINER_MICROSOFT_CLIENT_ID` (the application ID) and
   `RETAINER_MICROSOFT_CLIENT_SECRET`.

Then set `RETAINER_AUTH_SECRET` and `RETAINER_PUBLIC_ORIGIN`, and restart.

**Which addresses count.** Retainer uses a person's email address to match
invitations, so it only accepts one the provider verified. Google says so
itself. For Microsoft, a personal account's address counts, and a work or
school account's only when the token says its organization has proven to
Microsoft that it owns the address's domain (`xms_edov`). An organization that
has not verified its email domain with Microsoft cannot sign in with Microsoft
until it does; its people can use Google.

**One person, two ways in.** A person is the Google or Microsoft account they
first signed in with, matched by the provider's own ID for it, not by email.
Signing in later through the other provider with the same verified address
reaches the same person. An address the provider has not verified never
reaches someone else's account: that sign-in is refused, and so is a second
account from the same provider. Passkeys come after either.

Anyone with a verified Google or Microsoft address can sign in and create a workspace in their own organization. They see only workspaces they create or join.

Organizations have unlimited workspaces and members by default. At quota, workspace creation or invitations return `limit_reached`. Use `none` to remove a limit.

```sh
retainer-ops org limit --org Acme --workspaces 3 --members 10
retainer-ops org limit --org Acme --members none
```

Workspaces that existed before go into one organization named `Default`, with
no owner. Give it one once that person has signed in:

```sh
retainer-ops org list
retainer-ops member add --org Default --email dana@example.com --role owner
```

Owners and admins of an organization are admins in every workspace in it.
Everyone else gets a role in each workspace they are added to:

| Role   | Can                                                                                      |
| ------ | ---------------------------------------------------------------------------------------- |
| Viewer | See everything in the workspace                                                          |
| Editor | Also add and change records, comment and review                                          |
| Admin  | Also change the workspace's structure, and manage people and agents                      |

Copy an invite link from **Settings** and send it yourself. The CLI can invite people who have already signed in.

```sh
retainer-ops org create --name "Acme"
retainer-ops workspace create --name "Acme Clinic" --org Acme
retainer-ops workspace move acme-clinic --org Acme
retainer-ops member add --workspace acme-clinic --email ben@example.com --role editor
```

Removing a member or lowering their role takes effect on the next request, including requests from their connected OAuth apps. Revoke any keys they created separately.

Organization owners and admins delete a workspace from **Settings** by typing
its name. It disappears at once: its keys, connected apps and members lose
access. The server removes its data for good 7 days later, checking hourly
from the `control` (or `all`) process. Until then you can undo it, or remove
it at once:

```sh
retainer-ops workspace list                 # marks deleted ones and when they go for good
retainer-ops workspace restore acme-clinic
retainer-ops workspace purge                # removes every workspace deleted over 7 days ago
```

A deleted record keeps its unique values, such as a person's email, so no
other record can take them. To free them, pass the record's ID, which the
`unique_conflict` error gives. The record stays deleted:

```sh
retainer-ops record release <record-id> --workspace acme-clinic
```

Archiving a job plan keeps it and its history. To remove an archived plan,
or one that was never approved, for good, with its versions, drafts,
triggers, receipts, bulk reviews and its jobs' runs, actions and deliveries,
stop its live jobs first, then run the command once without
`--confirm-workspace`. It lists what it would remove and gives the workspace
ID to confirm with:

```sh
retainer-ops job-plan purge <plan-id> --workspace acme-clinic
retainer-ops job-plan purge <plan-id> --workspace acme-clinic --confirm-workspace <workspace-id>
```

It refuses an approved plan that isn't archived, a plan with a live job, and
a plan whose runs, previews, tool calls or agent tasks are still in progress,
and says which; it lists what it would remove only once nothing blocks it.

## Upgrading

Back up Postgres, pull the release, rebuild, and restart. Startup runs forward-only migrations and adds missing built-in system types to older workspaces. It leaves deleted types deleted and skips template objects and fields. Check the upgrade log. If a custom object blocks a built-in name, rename it and restart.

Stop every old Retainer container before starting the new version. Old writers can leave incompatible data, including search text that Retainer never rebuilds. Compose `up` handles this for a single container. For separate API and workers or multiple replicas, stop all Retainer containers and leave Postgres up (for example, `docker compose -f docker/compose.yml stop retainer`).

```sh
docker compose -f docker/compose.yml exec postgres \
  pg_dump -U retainer retainer > retainer-$(date +%F).sql
git pull && docker compose -f docker/compose.yml up --build -d
```

### From Postgres 17

Use `pg_dumpall` before pulling the release, while Postgres 17 is running. It preserves the `retainer_app` and `retainer_control` roles. Postgres 18 needs a fresh data directory and mounts its volume at `/var/lib/postgresql`, with data under `/var/lib/postgresql/18/docker`.

```sh
docker compose -f docker/compose.yml exec -T postgres \
  pg_dumpall -U retainer > retainer-pg17.sql
docker compose -f docker/compose.yml down
docker volume rm docker_pgdata
git pull && docker compose -f docker/compose.yml up -d --wait postgres
docker compose -f docker/compose.yml exec -T postgres \
  psql -U retainer -d postgres < retainer-pg17.sql
docker compose -f docker/compose.yml up --build -d
```

Expect two restore errors for the existing `retainer` role and database. On any other error, keep `retainer-pg17.sql` and leave Retainer stopped.

## Privacy requests

Retainer has no hard delete for a privacy request. Deleting a record hides
it but keeps its rows, and deleting the workspace removes everything. To
erase one person, handle it by hand in the database.

### Read-only deployment preflight

The serverless ops entry point accepts `{"command":"migration-status"}` and
returns `{command, protocol: 1, needsStop, reasons}` without changing database
rows, roles or schema. A missing command, error or unknown protocol means the
caller must stop the old version. This does not classify migrations as breaking
or restrict how migrations are written.

The check uses the same migration journal and timestamp comparison as Drizzle.
Pending SQL or missing extensions require a stop; on an older schema it returns
immediately without querying newer columns. It also checks these startup tasks:

- **Logins:** a fresh connection must authenticate as each configured role, and
  the existing role-safety checks must pass. An unchanged login needs no work
  (rewriting its randomized SCRAM verifier would have no useful effect). A
  changed password or unsafe role requires a stop, since old pools may reconnect.
  The authentication check assumes password authentication, as the hosted
  database uses; it cannot verify passwords on a server configured with trust
  authentication. It does not read password hashes or return credential errors.
- **Search:** any unmerged record with null search text requires a stop. Batches
  lock rows, but an old writer could otherwise recreate old-format search text.
- **Definitions:** any workspace whose built-in-definition digest differs,
  including an unresolved conflict, requires a stop. Upgrades change schema
  protections and can seed workspace profiles; do not run those changes alongside
  an older release. A failed workspace upgrade fails the ops migration.

When none is pending, a deployment orchestrator may skip `migrate` and roll
application code, accepting brief version overlap. The container upgrade
instructions above still stop first. An orchestrator must serialize deployments
and retain the stopped state after an interrupted migration, even if a subsequent
check reports no work because the migration already committed.

The independent serverless maintenance handler returns HTTP 503, `Retry-After: 5`
and the normal `{error: {code: "maintenance", message}}` shape. Browser
navigations receive a self-refreshing HTML page. It enforces the same edge secret
as the application. Its `X-Retainer-Maintenance: not-executed` header guarantees
that application code was never invoked; do not attach it to arbitrary failures.

Optional first-party extension execution is a development preview. See the
[execution topology, lifecycle and local verification](extensions-execution.md)
before enabling its Compose overlay. The default catalog is empty.
Members of a self-hosted server connect Tamloot with an API key: Connect with
Tamloot needs an OAuth client registered with Tamloot, which only the hosted
service has (`RETAINER_EXTENSION_OAUTH_CLIENTS`).

To enable Google Calendar in the optional extension runtime, include its
`google-calendar` bundle in the catalog and executable configuration. Create a
Google OAuth web client with the `openid`, `email`,
`https://www.googleapis.com/auth/calendar.events` and
`https://www.googleapis.com/auth/calendar.calendarlist.readonly` scopes. The
last one lets members choose which of their calendars sync; without it, only
their primary calendar syncs. Register
`<RETAINER_PUBLIC_ORIGIN>/app/connect/callback` as a redirect URI and set
`RETAINER_EXTENSION_OAUTH_CLIENTS` using the
[Calendar client configuration](specs/extensions-google-calendar.md#31-the-oauth-client).
Keep the client secret in your deployment environment. Workspace members can
connect after an admin activates the extension.

Before upgrading a workspace that already uses `calendarEntry` or
`calendarEntries` for a custom object, rename that object in its Schema
settings so the upgrade can add the built-in type.

Add `docker/compose.files.yml` for [private file storage](files.md), signed transfers, and durable deletion.

For isolated functions that upload transcripts, add
`docker/compose.extensions-files.yml` after the execution and file overlays.
[Execution and file networking](extensions-execution.md#isolated-transcript-uploads-with-local-file-storage)
explains the exact private byte-origin exception and its live verification command.


## Workspace agent on WhatsApp

With accounts mode and `docker/compose.agent.yml` enabled, a dedicated Meta
WhatsApp Business number can receive private messages for the workspace agent.
In Meta, approve a WhatsApp authentication template with a **Copy code**
button. Point the app's webhook at
`https://<retainer-origin>/webhooks/agent/whatsapp` and subscribe to
`messages` and `user_id_update`.

Set these optional variables in the Compose environment together with the
agent's existing runtime and database credentials. When you use the file or
extension overlays, the Retainer API service also runs WhatsApp maintenance.

| Variable | Value |
| --- | --- |
| `RETAINER_PUBLIC_ORIGIN` | The HTTPS origin of this Retainer deployment |
| `RETAINER_AGENT_WHATSAPP_PHONE_NUMBER_ID` | Meta's ID for the dedicated phone number |
| `RETAINER_AGENT_WHATSAPP_BUSINESS_NUMBER` | The dedicated phone number with its country code, digits only |
| `RETAINER_AGENT_WHATSAPP_ACCESS_TOKEN` | Meta system user token for the dedicated number |
| `RETAINER_AGENT_WHATSAPP_APP_SECRET` | The Meta app's signing secret |
| `RETAINER_AGENT_WHATSAPP_VERIFY_TOKEN` | The verification token entered in the Meta webhook setup |
| `RETAINER_AGENT_WHATSAPP_TEMPLATE` | The approved authentication template name |
| `RETAINER_AGENT_WHATSAPP_LANGUAGE` | Its language code, defaults to `en_US` |
| `RETAINER_AGENT_WHATSAPP_DIGEST_KEY` | A separate random secret of at least 32 characters |

Members connect in **Settings → Connections**. The workspace agent uses a dedicated number and private chats. WhatsApp Coexistence uses its own number and credentials. Check Meta eligibility for your markets and use case, then run the [live acceptance checks](specs/whatsapp-agent-channel.md#delivery-and-acceptance).
