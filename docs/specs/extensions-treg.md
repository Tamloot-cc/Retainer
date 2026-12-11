# treg extension: spec

Status: **built and live on hosted**, 2026-12-11 (Retainer #370,
`retainer-cloud` #85). The treg balance top-up and the live test are still
open (§14). Spike tests against treg's live API on
2026-12-11 are in §11.

Builds on the extension platform in [extensions.md](extensions.md) and the
extension tools in [extensions-tools.md](extensions-tools.md), which chat and
jobs already call. The platform's only change is passing the operator's
treg token to this one bundle, as it passes the Exa key to enrichment (§8).

## 1. The idea

The workspace agent often needs data that isn't in the workspace: a person's
work email, a company's headcount, the companies in a market, who is hiring
for a role, what a prospect posted last week. [treg](https://treg.to/docs) serves
that data. It is one API in front of about 120 data providers, and it picks
the provider, holds the provider keys and bills a prepaid balance.

The **treg** extension gives that data to the agent, in chat and in jobs. It
publishes two `read` tools: one finds the right treg tool for a job, and one
calls it. Retainer pays from its own treg balance, so a workspace installs
the extension and uses it, with no account or key of its own.

For example, a member asks the chat to "find 20 fintech companies in Tel
Aviv and add them as companies". The agent calls `treg_find_tool` with
"search companies by industry and location", gets `treg.companies.search`
first, calls it, and upserts the results. A job that
qualifies every new lead calls `treg.companies.enrich` on the lead's domain,
then `treg.companies.jobs` to see who is hiring.

## 2. Terms

treg's catalog has four levels:

- A **platform** is a source or topic: `people`, `linkedin`, `google`.
- A **job** (treg also says capability) is one task on a platform, such as
  `people.email.find`. Several providers can do the same job.
- A **provider** is the company that holds the data, such as Hunter or
  Apollo. Its API for one job is an **endpoint**, such as
  `hunter.people.email.find`.
- A **routed tool** (a route) is treg's own front door for a job, such as
  `treg.people.email.find`. A call to it tries the job's providers cheapest
  first and moves on when one misses or fails, until one answers. That
  chain is the **waterfall**; its ordered list of providers is the route's
  **plan**.

## 3. Decisions

| Question | Decision |
|---|---|
| Who pays? | Retainer, from one treg team's prepaid balance. The deployment operator holds the team's token, like `EXA_API_KEY` today (§8). |
| Routed or direct? | **Routed tools only.** The agent never calls a provider's endpoint directly. Every call goes through a route, and every route's behaviour is set by headers the extension sends (§5). |
| Which data? | A fixed list of 69 routed tools on 14 platforms, for lead generation, qualification, enrichment, prospecting and scraping (§4). A workspace gets all of them or none. Members fit them to their needs through what they ask for. |
| Which tools? | Two `read` tools, `treg_find_tool` and `treg_call` (§6). 69 tools of their own would crowd every chat session, since chat pins every installed `read` tool. |
| How is each route limited? | By settings fixed in the extension's code, the same for every workspace and deployment: a cost ceiling, providers to leave out, filter strictness and verification (§5). No screen or installation setting edits them in v1; changing one is a release. |
| Spending limit per call | $0.25 by default, lower on some routes (§5). Sent as `X-Treg-Route-Max-Cost`, which caps a route's whole waterfall. |
| Bulk jobs, research agents, premium lookups | Out. No route uses them. |
| Map-based sources? | Out, by the owner's choice. The three Google Maps routes are not on the list, and no listed route uses a map provider (§4). |
| Budget per workspace | None in v1. The prepaid balance is the only hard stop. |
| Where is spend recorded? | In treg's ledger, tagged with the installation (§7). Retainer stores no cost in v1. |
| Can a workspace turn sources off? | Not in v1. Installing the extension turns all of it on; uninstalling turns it off. |

## 4. The routes

From `https://treg.to/catalog/platforms` on 2026-12-11.

| Platform | Routed tools (all start with `treg.`) |
|---|---|
| `people` (7) | `people.search`, `people.enrich`, `people.identity.resolve`, `people.email.find`, `people.email.find.personal`, `people.email.verify`, `people.phone.find` |
| `companies` (6) | `companies.search`, `companies.similar`, `companies.enrich`, `companies.news`, `companies.jobs`, `companies.jobs.search` |
| `linkedin` (7) | `linkedin.user.profile`, `linkedin.user.posts`, `linkedin.company.profile`, `linkedin.company.posts`, `linkedin.post.detail`, `linkedin.post.comments`, `linkedin.post.reactions` |
| `web` (11) | `web.search`, `web.search.news`, `web.search.publications`, `web.extract`, `web.extract.structured`, `web.crawl`, `web.map`, `web.url.metrics`, `web.backlinks.list`, `web.backlinks.summary`, `web.anchors.list` |
| `google` (6) | `google.serp.organic`, `google.serp.news`, `google.serp.scholar`, `google.keywords.ideas`, `google.keywords.volume`, `google.keywords.trends` |
| `bing` (1) | `bing.serp.organic` |
| `jobs` (1) | `jobs.salary.benchmark` |
| `x` (4) | `x.user.profile`, `x.user.posts`, `x.post.comments`, `x.search.posts` |
| `instagram` (8) | `instagram.user.profile`, `instagram.user.posts`, `instagram.user.reels`, `instagram.post.detail`, `instagram.post.comments`, `instagram.hashtag.posts`, `instagram.search.users`, `instagram.search.reels` |
| `tiktok` (7) | `tiktok.user.profile`, `tiktok.user.videos`, `tiktok.video.detail`, `tiktok.video.comments`, `tiktok.comment.replies`, `tiktok.search.users`, `tiktok.search.videos` |
| `facebook` (3) | `facebook.user.profile`, `facebook.user.posts`, `facebook.post.comments` |
| `youtube` (5) | `youtube.channel.profile`, `youtube.channel.videos`, `youtube.video.detail`, `youtube.video.comments`, `youtube.search.videos` |
| `reddit` (2) | `reddit.subreddit.posts`, `reddit.post.detail` |
| `threads` (1) | `threads.search.posts` |

Not on the list:

- **The Google Maps routes**, by the owner's choice: `treg.google.serp.maps`,
  `treg.google.serp.local` and `treg.google.maps.reviews`. Every other route's
  plan was checked on 2026-12-11, and none uses a map provider.
- **Platforms with no route.** Reviews (Yelp, Tripadvisor, Trustpilot,
  Glassdoor), job boards (Indeed, RemoteOK, We Work Remotely, Hacker News),
  ad libraries (`ads`, `tiktok-ads`), Crunchbase, DuckDuckGo, GitHub,
  `creators`, Bluesky and Product Hunt have only direct endpoints, so they
  are out. The other platforms also lose their jobs without a route:
  `people` has 57 jobs and 7 routes.
- Platforms left out on their own merits: Chinese platforms, AI generation,
  own-account advertising and analytics, Slack and Postiz, market data,
  marketplaces and entertainment.

The list, with each route's settings (§5), is a constant in the extension's
source. A route treg adds later is not used until it is added there, in a
new release. Next to it the bundle carries a snapshot of each listed
route's catalog entry: its name, summary and parameters, from
`GET https://treg.to/catalog/endpoints/<id>` (public, no token, no charge).
A script in the repo regenerates the snapshot, and prints each route's plan
next to its settings for the review in §5, before every release that
touches the extension. The extension stores nothing and needs no schedule.
If treg changes a route's parameters between releases, a call with the old
ones gets a free 422 naming what is missing (§6.2).

## 5. Per-route settings, fixed for the whole product

Each route's behaviour is set by request headers, and the extension sends
them on every call. The values are constants in the extension's source, the
same for every workspace, hosted and self-hosted. v1 has no screen, no
installation setting and no environment variable for them, and the tool
input has no field for them, so neither an admin, a member nor the agent
can change them. Changing one is a new release.

**The settings.** Every route starts from the defaults; the table below
names the routes that differ.

| Setting | Header | Default | What it does |
|---|---|---|---|
| `maxCost` | `X-Treg-Route-Max-Cost` | `0.25` | The most the whole call may cost, in USD. treg skips, without calling or charging, any provider that would push the total past it. Checks and extra attempts asked for by the settings below count inside it (§11). |
| `exclude` | `X-Treg-Route-Exclude` | none | Providers this route never tries, by provider name (`tavily`). Applies to this route's calls only. |
| `strictFilters` | `X-Treg-Route-Strict-Filters` | off | On (`1`) never calls a provider that can't apply a filter the agent sent (a free 422 when none can), and drops rows that clearly break a filter. |
| `verify` | `X-Treg-Route-Verify` | off | Checks each email or phone a find returns, as its own charge, in `_treg.verification`. `strict` also treats a hit the check calls invalid as a miss and asks the next provider, at most two more times. Only the email and phone finds accept it. |
| `domainMatch` | `X-Treg-Route-Domain-Match` | off | `strict`: when the agent sent a domain, an email at another domain doesn't end the call; the route asks up to two more providers before returning it. Only the work email find accepts it. |
| `decisive` | `X-Treg-Route-Decisive` | off | On: a verification counts only when it decides (`valid` or `invalid`); otherwise up to two more checkers are asked. Only the email check accepts it. |

The waterfall is always on: a miss tries the next provider. treg's other
route headers are not sent: `Prefer` (cheapest first is the point of a
route), `Confirm` (a second provider must return the same email, which
doubles the price of every hit), `Complete` (keeps asking dearer providers
until every field is filled) and `Ad-Hashes` (hashed emails for ad
audiences, which Retainer doesn't upload).

**The routes that differ**, from each route's plan on 2026-12-11:

| Route | Fixed settings | Why |
|---|---|---|
| `treg.people.email.find` | `maxCost 0.05`, `verify strict`, `domainMatch strict` | 27 of 35 providers cost $0.04 or less per hit. The eight above cost $0.06–$0.15 and, where treg has measured them, find 9–24% of what they're asked for. Every address is checked before the agent sees it, and a dead one sends the route on to the next provider. A LinkedIn-only provider often returns a former employer's address, so an off-domain hit keeps the route looking. A find with its check came to $0.0085 in the spike (§11); three of each stay under $0.05. |
| `treg.people.email.find.personal` | `verify strict` | Its cheapest provider costs $0.04, so it keeps the default ceiling, which skips Sixtyfour at $0.60. |
| `treg.people.email.verify` | `maxCost 0.05`, `decisive on` | Its 20 checkers cost $0.034 or less. `catch_all` and `unknown` don't tell the agent whether to send. |
| `treg.people.phone.find` | `verify on` | The default ceiling keeps 20 of its 26 providers and skips the six dearest, up to Lusha at $0.75 per hit and Sixtyfour at $0.90. The check says the line is live, which still doesn't prove whose number it is. |
| `treg.people.identity.resolve` | `maxCost 0.05` | Keeps three providers at about $0.04 and skips Icypeas, which costs $0.19 per hit and finds 4%. |
| `treg.people.search`, `treg.companies.search` | `strictFilters on` | A search for "fintech in Tel Aviv" must not come back with whatever the serving provider could match. Searches are priced per row, so the default ceiling also bounds the page: Ocean.io ($1.62 per row) and Enrich Layer ($3 per row) are always skipped. |
| `treg.web.search` | `maxCost 0.02` | 16 of 19 providers cost two cents or less. It skips Linkup ($0.055), Exa ($0.10) and ScrapeGraphAI ($0.16, which works 17% of the time). |
| `treg.web.extract` | `maxCost 0.02`, `exclude tavily, olostep` | Every provider costs a cent or less. Tavily works 8% of the time and Olostep 15%. Their failures are free but slow, and a run has 120 seconds. |

**Advice.** `treg.companies.search` also carries a fixed line of advice,
added to its summary in `treg_find_tool` (`tregRouteAdvice`): describe the
companies in `q` with the place written in, and leave `country` empty. On the
live routes (2026-12-11), `q` with `country` matched no provider (a free
422), and `industry` with `country` missed at the ceiling, with or without
strict filters. `q` with the place in its text, or `industry` alone, was
served. The structured miss is treg's mapping and was reported to treg.

The other 60 routes use the defaults. The $0.25 ceiling also skips dearer
providers such as People Data Labs and CompanyEnrich in `treg.people.enrich`,
and CompanyEnrich ($0.98) in `treg.companies.similar`.

The settings are reviewed with each release against treg's plans, which
change as providers come and go.

**On treg's side.** treg can't hold the route list for us: an agent token's
`tool_access` names only the team's own tools, and it refused route ids,
job ids and provider names alike (§11). The extension's list is the only
gate on which routes run. A daily spend cap on the agent token
(`daily_spend_cap_micro`) works as a ceiling for all workspaces together:
once it is reached, treg refuses each call before calling anyone, with a
free 429 `member_spend_cap_reached` (§11). v1 sets none, by the owner's
choice. The operator can set one in treg at any time, with no release.

## 6. The tools

Both tools are `read`, with a `workspace` connection, so chat adds them to
every session and a job plan can use them once approved, like any installed
`read` tool. Tool inputs and outputs must be closed objects
(`additionalProperties: false`), so a route's parameters and answer, which
differ for every route, travel as JSON text.

### 6.1 `treg_find_tool`

Finds routed tools for a job, described in plain words.

Input:

- `query`: string, up to 300 characters. The job and the kind of source,
  not the subject and not a vendor: "find a person's work email", "search
  companies by industry and location", "companies similar to a domain".
  treg's search matches words in tool descriptions, so a query about the
  subject finds nothing: "dental clinics Tel Aviv" returned no tools in the
  spike, while a query naming the job found its tool first (§11). May be
  empty.
- `platform`: optional string, one of the list's platforms.

Output: `tools`, up to 8 items, each with:

- `id`: the id to pass to `treg_call`.
- `name` and `summary`.
- `price`: the cheapest provider's price and the route's ceiling as text,
  such as "from $0.00095 per hit, at most $0.05".
- `params`: what the route accepts as JSON text (each parameter with its
  type and whether it is required, an example where the catalog supplies
  one, and the combinations that identify a subject, such as a domain with
  a full name, or a LinkedIn URL).

The extension calls `GET https://treg.to/catalog/search?q=…&limit=25` for
treg's ranking, keeps the listed routes, and fills each from the snapshot
(§4). When the query is empty, the search keeps nothing or treg doesn't
answer, the tool returns the listed routes from the snapshot instead, those
of `platform` when it is given.

### 6.2 `treg_call`

Calls one routed tool.

Input:

- `id`: a route id from `treg_find_tool`.
- `query`: optional JSON text of an object of query parameters, up to
  16,384 characters. Array values use repeated query keys.
- `body`: optional JSON text of the request body object, up to 16,384
  characters. The listed routes are POST endpoints and receive an empty
  object when the body is omitted.
- `maxItems`: optional integer, 1–50, default 10: the most items kept in
  any list in the answer.

Output:

- `status`: the HTTP status, or 0 if there was no HTTP response.
- `result`: the answer as JSON text, shaped as below and cut to 48 KiB so
  the run's output stays under the platform's 64 KiB limit.
- `omittedItems`: how many list items `maxItems` removed, 0 when none.
- `truncated`: true when `result` was cut at 48 KiB.
- `costUsd`: what treg charged, from `X-Treg-Cost-Micro`.
- `callId`: treg's `X-Treg-Call-Id`, for support and for reading a stored
  answer again.
- `servedBy`: the provider that answered (`X-Treg-Served-By`), or empty.
- `error`: empty, or a short reason: `not_in_set`, `invalid_json`,
  `treg_refused` (a refusal with `X-Treg-Error: 1`, with treg's code, such
   as `insufficient_balance` or `member_spend_cap_reached`, in `result`),
  `provider_error` or `pending`.

The extension refuses before calling when the id is not a listed route, or
`query` or `body` isn't a JSON object. Each POST to
`https://treg.to/call/<id>` carries:

- `X-Treg-Token`: the operator's token (§8).
- `X-Treg-Meta: installation=<installationId>` from the run envelope, never
  from the input (§7).
- The route's settings headers (§5).
- `Idempotency-Key: <runId>`: a retried attempt of the same tool run returns
  treg's stored answer and is not charged again. In the spike the repeat came
  back with the same call id, `replay: true` and $0. A call that fails frees
  its key, so a corrected retry is a new call.

**Shaping the answer.** treg's answers are often far larger than an agent
should read: a Maps search came back at 409 KB, and a company's job openings
at 114 KB (§11). The extension reads at most 8 MiB of treg's answer; a larger one is not
read and comes back as `provider_error`, with its status, cost and call id,
and a note to narrow the request. A final answer with no body is also
`provider_error`, not an empty result. Before returning, the extension:

1. Drops `raw`. It repeats `output` in the provider's own shape, and was
   about half of every routed answer in the spike.
2. Keeps from `_treg` only what the agent acts on: `served_by`, `outcome`,
   `tried` (provider, outcome, charge), `charged_micro`, `capped`, `advice`,
   `domain_match`, `verification` and `ignored_filters`. `dropped`, the
   providers a route didn't try and why, can run to dozens of lines.
3. Removes null and empty values.
4. Keeps the first `maxItems` items of every list and counts the rest in
   `omittedItems`.
5. Cuts what is left at 48 KiB and sets `truncated`. The string can end
   mid-value. If JSON escaping would put the full run result over 64 KiB,
   the cut comes earlier.

On the Maps answer, steps 1–4 with 10 places gave 16.6 KB; with 20, 33 KB.

treg keeps a provider's answer, readable for free at
`GET /calls/<call id>/result` with `offset` and `limit`, but for a routed
call only each provider's raw answer is stored, not the normalized `output`.
v1 doesn't page through it: the agent narrows its request or lowers
`maxItems` instead.

treg checks a route's input before calling anyone and answers a free 422
that names what is missing: a Maps search sent with `query` instead of `q`
got `identity_incomplete` naming `{q}`. A route with `strictFilters` on
answers a free 422 when no provider can apply the filters; the agent drops
a filter or the setting stays and the agent says so. A 429 or 5xx means
treg has already tried every provider it could and is returned with
`provider_error`. An asynchronous provider that is still running after
treg's 60 seconds returns HTTP 202 and `pending` with its `callId`; v1 does not poll it,
and the agent is told not to call again.

### 6.3 What the agent is told

The tool descriptions carry the rules treg gives agents, briefly:

- Describe the job to `treg_find_tool`, and send what you know about the
  subject (an email, a domain, a LinkedIn URL).
- A found email or phone is a best match, not a confirmed one, whatever
  the answer's own `verified` or `confidence` says. In the spike a made-up
  name at stripe.com came back as `zp@stripe.com`, confidence 0.9,
  `verified: true`; `treg.people.email.verify` then answered `catch_all`,
  `valid: false` (§11). The email and phone finds check every hit (§5):
  read `_treg.verification.verdict`, which wins over the provider's own
  flag, send nothing to `invalid`, and treat `catch_all`, `risky` and
  `unknown` as unconfirmed. Check any other address, such as a row from a
  people search, with `treg.people.email.verify` before a job sends to it.
  Read `_treg.advice` and `_treg.domain_match`.
- Never repeat the same find: every hit is billed, repeats included.
- Write what you learned to records as usual. The extension keeps no copy
  of the answer beyond the normal tool result.

## 7. Spending and cost tracking

**Per call.** Each route's `maxCost` (§5) is the limit. Confirmed in the
spike (§11): the ceiling bounds the whole waterfall, misses included. A
provider that would push the total past it is **skipped** (`outcome:
skipped`, "would exceed max cost"), not called and not charged, and the
route goes on to the next. When none is left, the answer is a 200 miss with
`capped: true`. Searches are priced per row: the agent sets `limit` low,
and the ceiling skips a provider whose page would cost more.

**Over time.** There is no budget per workspace in v1. If one is needed,
treg's budgets per tag (`PUT /orgs/{org}/budgets/installation/<id>`, daily
or monthly) work on the tag below, with no extension change.

**The record.** treg's ledger. Every call carries
`X-Treg-Meta: installation=<installationId>`. The installation belongs to one
workspace, so the operator reads spend per workspace from
`GET https://treg.to/orgs/{org}/usage/by-tag?key=installation&days=30` and
joins it to `extension_installations`. `{org}` is the team's numeric
`org_id` from `GET /orgs`. treg recommends this ledger for billing over its
call log, which can drop rows under load.

The spike checked it: a call tagged `installation=spike-t3` appeared under
that value with its charge and a call count. The answer also gives
`attributed_micro` and `unattributed_micro`, so untagged spend on the team
shows up. A replayed call and an uncharged miss add nothing.

The tag comes from the run envelope, so the agent cannot charge another
installation. treg allows letters, digits and `. _ - :` in a tag value, which
a UUID satisfies.

Retainer keeps no separate cost ledger in v1. The normal `treg_call` tool
result includes `costUsd` and `callId`, so the agent can say what a call cost.

## 8. Credentials and setup

- **The token.** An agent token of Retainer's treg team
  (`treg org agent-new retainer`), set by the operator as `TREG_TOKEN`. The
  launcher passes it only to the `treg` bundle's runs, as it passes
  `EXA_API_KEY` only to `enrichment` (`launcher/docker.ts:456`). On hosted,
  the runner function's environment carries it for the `treg` job only, as
  it carries `EXA_API_KEY` for `enrichment` (§9). A separate agent token makes Retainer's calls
  appear under their own name in treg and can be revoked alone.
- **Not configured.** Without `TREG_TOKEN`, setup fails with
  `provider_not_configured` and both tools return it, as the enrichment
  extension does without an Exa key. Self-hosted deployments can leave the
  extension uninstalled.
- **Install.** An admin installs **treg** from Extensions. The install notice
  says what leaves the workspace: whatever the agent puts in a call, such as
  names, email addresses, domains and profile URLs, goes to treg and the
  provider that serves it. The extension has no settings in v1 (§5).
- **Egress.** Runs reach `treg.to` only. Hosted job functions have open
  egress today (extensions-lambda.md §4).

## 9. Hosted rollout (`retainer-cloud`)

- The bundle is `treg`, within the 12-character limit for hosted bundle names.
- Add a `TREG_TOKEN` GitHub environment secret, required when
  `EXTENSION_BUNDLES` contains `treg`, and apply the same value locally as
  `TF_VAR_treg_token` before publishing, as `EXA_API_KEY` works today
  (`retainer-cloud/docs/extensions.md`). The token is captured in each
  immutable runner version, so a rotation is applied before the next release
  and the old token stays valid while installations still run older versions.
- Allow `treg` in `FIRST_PARTY_BUNDLES` (`release-descriptor.mjs`). It is an
  extension with a manifest, like enrichment, not a runner, so it doesn't go
  in `RUNNER_BUNDLES`. Then an operator apply with `treg` in the bundles
  creates the runner and widens the invoke policies, `treg` goes into
  `EXTENSION_BUNDLES`, and `deploy-aws.yml` publishes it.
- Top up the treg team's balance and turn on automatic top-ups, so a dry
  balance doesn't stop every workspace's calls at once (402
  `insufficient_balance`).

## 10. Tests

- **Unit:** the route list (a Maps route and a direct endpoint id refused
  as `not_in_set`); the fixed settings (each route in §5 sends exactly
  its headers, a route not named there sends only the default ceiling,
  `exclude` joined by commas, nothing taken from the input); `invalid_json`; the tag from the envelope;
  `Idempotency-Key` equal to the run id across attempts; shaping (`raw` and
  `_treg.dropped` removed, nulls removed, lists cut to `maxItems` with
  `omittedItems`, truncation at 48 KiB) on the spike's recorded answers as
  fixtures; the fallback for an empty, fruitless or failed search;
  the snapshot covering exactly the listed routes; mapping of
  treg's refusals and provider errors; `provider_not_configured`.
- **Integration:** an installed treg extension's tools are pinned in a new
  chat session; a job plan using `treg_call` can be approved and run against
  a fake treg server that records the headers it receives.
- **Live, on staging:** with Retainer's agent token, through the deployed
  extension: `treg.companies.enrich`, `treg.people.email.find` with its
  verification and domain match, and `treg.companies.search` with a filter;
  check the charges in treg's ledger under the installation's tag, allowing
  for the report's lag (§11).

## 11. Spike results

Run on 2026-12-11 on a development treg team, before any Retainer code, in
two rounds: rows 1–9 with the treg CLI ($0.048), rows 10–13 over HTTP with
an agent token like the one Retainer will use ($0.018). The spike's agent
token was revoked afterwards.

| # | What | Call | Result | Charged |
|---|---|---|---|---|
| 1 | Routed waterfall, ceiling $0.01 | `treg.people.email.find`, made-up name at stripe.com | Two misses, then a hit from the third provider: `zp@stripe.com`, confidence 0.9, `verified: true` | $0.0045 |
| 2 | Ceiling below the second provider, $0.002 | same, another made-up name | First provider missed; the other 19 `skipped`, "would exceed max cost"; 200 miss, `capped: true` | $0 |
| 3 | Direct call over the ceiling, $0.01 | `hunter.people.email.find` ($0.0245) | 402 `route_max_cost`, estimate $0.0245, provider not called | $0 |
| 4 | Wrong input | `treg.google.serp.maps` with `query` | 422 `identity_incomplete`, names the `{q}` it needs | $0 |
| 5 | Idempotent replay, tagged | `treg.google.serp.maps`, `q` "dental clinic Tel Aviv", twice with one key | 101 places, 409 KB (`output` 204 KB, `raw` 205 KB); the repeat had the same call id, `replay: true` | $0.0014, then $0 |
| 6 | Catalog search | 6 job queries, free | Routed tools came first for the five that matched; 8 results 5–15 KB with parameters; a subject query ("dental clinics Tel Aviv") found nothing | $0 |
| 7 | Typical answers | `treg.companies.enrich` monday.com; `treg.web.extract` a clinic site; `treg.companies.jobs` monday.com | 2.4 KB; 19 KB; 114 KB (`output` 56 KB), served by the second provider at $0.04 | $0.0009, $0.00025, $0.04 |
| 8 | Verify the guess from 1 | `treg.people.email.verify` `zp@stripe.com` | `valid: false`, `catch_all` | $0.00075 |
| 9 | Ledger | `GET /orgs/{org}/usage/by-tag` | Tagged calls listed per tag value, with attributed and unattributed totals | $0 |
| 10 | Route list on the agent token | create an agent token with `tool_access` set to route ids, then job ids, then a provider name | Refused every time: "unknown tool/skill(s)". `tool_access` names only the team's own tools | $0 |
| 11 | Verification, ceiling $0.05 | `treg.people.email.find` with `Verify: true`, made-up name at stripe.com | The third provider's hit ($0.0045), checked by BounceBan ($0.004): verdict `invalid` while the provider said `verified: true`; `_treg.advice` says the verdict wins | $0.0085 |
| 12 | Verification inside the ceiling, $0.006 | same, another made-up name | Hit at $0.0045, then a cheaper checker (MillionPhones, $0.00075) so the total stayed under the ceiling: verdict `catch_all` | $0.00525 |
| 13 | Daily spend cap on the agent token, $0.02 | the next find after $0.0178 spent | 429 `member_spend_cap_reached` with the spend, the estimate and the reset time; no provider called | $0 |

The tagged calls of rows 10–13 reached the by-tag report about ten minutes
after they ran: the report lags, so a cost check right after a call reads
`costUsd` instead.

Calls 3 to 5 used a direct endpoint and Google Maps search, which the list
no longer includes (§4); their findings on the ceiling, input errors,
replay and answer size still apply.

What changed in this spec because of them:

- Routes skip providers above the ceiling, so the ceiling alone keeps the
  dearest providers out, and `exclude` is only for providers we don't want
  at any price (§5).
- `treg_call` shapes answers and takes `maxItems` (§6.2). A 48 KiB cut alone
  would have returned a broken fragment of the Maps answer.
- `treg_find_tool` guides queries toward the job and falls back to the
  listed routes (§6.1).
- The email and phone finds verify what they find, and the agent's rules
  say a find's own `verified` flag is not proof (§5, §6.3).
- Verification counts inside the ceiling and treg picks a checker that fits,
  so `treg.people.email.find` keeps its $0.05 with `verify strict` (§5).
- `tool_access` can't hold the route list; the extension's list is the only
  gate, and the token's daily spend cap is the backstop the operator can
  turn on (§5).

## 12. Open questions

- **A ceiling that leaves no room for a check.** When a hit uses up all
  but less than the cheapest checker's price, the spike didn't see whether
  treg returns the hit unchecked or skips it; the made-up names kept
  missing. At $0.05 the email find always leaves room, so v1 doesn't depend
  on it.
- **Answers the agent wants whole.** A page extract or a long job list can be
  cut at 48 KiB even after shaping. If agents keep hitting `truncated`, a
  later version can page through the stored answer, or keep shaped answers
  in the run's file storage.

## 13. Later

- Direct endpoints for the platforms without a route (reviews, job boards,
  ad libraries, GitHub), with a price rule of their own.
- Spend in the app: a usage table for external calls, filled from each
  call's `X-Treg-Cost-Micro` and `X-Treg-Call-Id`, next to `ai_usage`, with
  prices on model tokens too.
- Budgets per workspace on treg's tag budgets.
- Sources a workspace admin can turn off.
- Moving Company Enrichment from Exa onto treg, which serves Exa's company
  and people search among others.

## 14. Delivery

One Retainer PR and one `retainer-cloud` PR, then the operator's setup.

**Retainer PR**

- The `treg` bundle in `packages/runner/src` (`treg.ts`, `treg-contract.ts`,
  `treg-routes.ts` with the route list and fixed settings, the generated
  catalog snapshot), registered in `packages/runner/src/registry.ts` like
  enrichment.
- The snapshot script, with the plan printout for the settings review.
- `TREG_TOKEN` passed to the `treg` bundle only: `extension-launcher.ts`
  and `launcher/docker.ts` next to `EXA_API_KEY`, and the hosted runner's
  environment.
- The install notice (§8).
- The tests in §10, with the spike's answers as fixtures.

**`retainer-cloud` PR**: the secret, the Terraform variable, and the bundle in
`FIRST_PARTY_BUNDLES` (§9).

**Operator, before the hosted release**: create the agent token
(`treg org agent-new retainer`, no tool list, no cap), store it as the
secret, top up the treg balance and turn on automatic top-ups. Then the
live staging test in §10.

**Done, 2026-12-11:**

- Retainer #370, live as `2bcb35cd`.
- `retainer-cloud` #85, merged as `218e6de`.
- The agent token `retainer` (all tools, no cap), stored as the `TREG_TOKEN`
  production secret and as `TF_VAR_treg_token` in the operator's `.env`.
- The operator apply: the runner and its log group, plus three invoke
  policies and the Lambda endpoint policy widened. 2 resources added,
  4 changed.
- `treg` added to `EXTENSION_BUNDLES`.
- `deploy-aws.yml` published runner version 1.

**Still open:**

- The treg balance top-up and automatic top-ups. They need the owner's
  card, through `treg topup`.
- Structured company searches. `treg.companies.search` with `industry` and
  `country` misses on treg's side (reported). The route's advice (§5) steers
  the agent to `q` until it's fixed.

**Live test, 2026-12-11.** Run in the Co-Retainer workspace through
`retainer agent chat`, with the CLI login elevated. A non-elevated CLI chat
gets `elevation_required` on every extension tool call, because a tool run
writes a run record; web chat doesn't need elevation. Every call used the
`retainer` agent token and was tagged `installation=<id>` in treg's ledger.

| Call | Served by | Cost |
| --- | --- | --- |
| `treg.companies.enrich` `{domain: stripe.com}` | getleadsio | $0.0009 |
| `treg.people.email.find` (name + domain), verify strict | crawl4ai + bounceban check: `valid`, `domain_match: true` | $0.00495 |
| `treg.companies.search` `{industry, country}` | none: tomba missed, quickenrich 422, prospeo 400, enrichlayer over the ceiling | $0 |
| `treg.companies.search` `{q}`, run directly with the same headers | hunter, 5 rows | $0 |

The snapshot can be refreshed with `node scripts/snapshot-treg-catalog.mjs`.
