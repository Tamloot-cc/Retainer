# treg extension: spec

Status: **proposed**, 2026-12-11. Nothing here is built. Spike tests
against treg's live API on 2026-12-11 are in §10.

Builds on the extension platform in [extensions.md](extensions.md) and the
extension tools in [extensions-tools.md](extensions-tools.md), which chat and
jobs already call. It needs no platform change.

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

## 2. Decisions

| Question | Decision |
|---|---|
| Who pays? | Retainer, from one treg team's prepaid balance. The deployment operator holds the team's token, like `EXA_API_KEY` today (§7). |
| Which data? | One fixed set of 31 platforms for lead generation, qualification, enrichment, prospecting and scraping (§3). A workspace gets all of it or none. Members fit it to their needs through what they ask for. |
| Which tools? | Two `read` tools, `treg_find_tool` and `treg_call` (§4). The set holds about 550 jobs, too many for a tool each. |
| Routed or direct? | Routed tools first. treg's routed `treg.*` tools pick the cheapest provider that answers and move on when one misses. A provider's own endpoint is for a job without a route or a field only that provider returns. |
| Spending limit per call | $0.25 (§5). The extension refuses an endpoint listed above it, and every call carries `X-Treg-Route-Max-Cost: 0.25`, which caps a routed call's whole waterfall. |
| Bulk jobs, research agents, premium lookups | Out. The price rule removes them today, and they don't fit an agent that works one record at a time. No routed tool uses them, so routes lose nothing. |
| Budget per workspace | None in v1. The prepaid balance is the only hard stop. |
| Where is spend recorded? | In treg's ledger, tagged with the installation (§6). Retainer stores no cost in v1. |
| Map-based sources? | Out, by the owner's choice: Google, Bing, DuckDuckGo and Apple Maps, the `places` platform and other place searches (§3). Review sites stay. |
| Can a workspace turn sources off? | Not in v1. Installing the extension turns all of it on; uninstalling turns it off. |

## 3. The set of platforms

From `https://treg.to/catalog/platforms` on 2026-12-11. Counts are treg's
jobs (capabilities), each served by one or more provider endpoints.

| Group | Platforms (jobs) |
|---|---|
| People and companies | `people` (52), `companies` (107), `linkedin` (35), `crunchbase` (1) |
| Web search and scraping | `web` (45), `google` (23: search results, news, keywords), `bing` (12), `duckduckgo` (2) |
| Reviews | `yelp` (3), `tripadvisor` (4), `trustpilot` (2), `glassdoor` (2) |
| Hiring signals | `jobs` (2), `indeed` (1), `remoteok` (1), `weworkremotely` (1), `hackernews` (3) |
| Social and community signals | `x` (60), `instagram` (28), `tiktok` (40), `facebook` (18), `youtube` (17), `reddit` (14), `github` (12), `creators` (9), `threads` (8), `bluesky` (3), `producthunt` (3), `linkinbio` |
| Ad spend | `ads` (14), `tiktok-ads` (4, the public ad library) |

That is 526 jobs, 69 of them with a routed tool, over about 1,935 endpoints.
Within these platforms the set excludes:

- **Endpoints on the caller's own account** (`scope: own_account`). With
  Retainer's token they would act on Retainer's treg accounts.
- **Actions** (`kind: action`), such as publishing a post.
- **Endpoints listed above $0.25** (§5).
- **Map-based sources**, by the owner's choice:
  - Google Maps: the jobs `google.serp.maps`, `google.serp.local` (the local
    pack) and every `google.maps.*` job (reviews, contributor reviews,
    popular times, posts, photo details, rank and rank grid), with their
    routed tools `treg.google.serp.maps`, `treg.google.serp.local` and
    `treg.google.maps.reviews`.
  - Other maps: `bing.maps.search`, `duckduckgo.maps.search`, and the whole
    `apple-maps` and `places` platforms.
  - Other place searches: `web.places.*` (Brave's place search),
    `instagram.search.locations` (places by GPS coordinates) and
    `web.scrape.job.start` (a Google Maps lead scrape, also over the price).
  - Endpoints outside those jobs: `anyapi.maps.contacts`,
    `dataforseo.x.serp-google-maps-task-post`, `serpapi.x.duckduckgo-maps`,
    `dataforseo.x.business-data-business-listings-search-live` (Google Maps
    businesses), `openmart.businesses.lookup.google-place` (one provider of
    `companies.lookup`), `anyapi.instagram.search_locations` and
    `tikhub.x.instagram-v3-get-location-nearby`.

  No remaining routed tool uses a map provider: only the excluded Maps
  routes did. The review sites (Yelp, Tripadvisor, Trustpilot, Glassdoor)
  stay; they are directories with reviews, not maps.

Left out entirely: Chinese platforms (Douyin, Weibo, Xiaohongshu and the
rest), AI generation (video, image, voice, music), own-account advertising
and analytics (Google Ads, Meta Ads, Analytics, Search Console, Tag Manager,
Business Profile), Slack and Postiz, market data, marketplaces and
entertainment. `app-store`, `google-play`, `shopify` and `ai-judge` were
considered and left out; adding a platform later is a one-line change.

The extension holds the platform slugs and the excluded job and endpoint
ids, not the endpoint list. A job id such as `google.serp.maps` names the job across
every provider that serves it, so excluding it removes them all. Endpoint ids
don't reliably name their platform (`scrapecreators.x.v1-linkedin-ad` is a
LinkedIn tool), so the extension reads each platform's endpoints from
`GET https://treg.to/catalog/platforms/<slug>` (public, no token, no charge)
and keeps the list in its installation storage, refreshed once a day,
leaving out the excluded jobs and endpoints, and any endpoint whose id
contains `maps`, `places` or `coordinates`, so a map tool treg adds later
stays out too. Other new treg endpoints in these platforms arrive without a
new release.

## 4. The tools

Both tools are `read`, with a `workspace` connection, so chat adds them to
every session and a job plan can use them once approved, like any installed
`read` tool. Tool inputs and outputs must be closed objects
(`additionalProperties: false`), so a provider's parameters and answer, which
differ for every endpoint, travel as JSON text.

### 4.1 `treg_find_tool`

Finds treg tools for a job, described in plain words.

Input:

- `query`: string, up to 300 characters. The job and the kind of source,
  not the subject and not a vendor: "find a person's work email", "search
  companies by industry and location", "companies similar to a domain".
  treg's search matches words in tool descriptions, so a query about the
  subject finds nothing: "dental clinics Tel Aviv" returned no tools in the
  spike, while a query naming the job found its tool first (§10). May be
  empty.
- `platform`: optional string, one of the set's slugs.

Output: `tools`, up to 8 items, each with:

- `id`: the id to pass to `treg_call`.
- `routed`: true for a `treg.*` routed tool.
- `name` and `summary`.
- `price`: the listed price as text, such as "$0.001 per call" or "from
  $0.00095 per hit, routed".
- `params`: the accepted parameters as JSON text (query or body, each with
  its type, whether it is required and an example), from treg's catalog entry.

The extension calls `GET https://treg.to/catalog/search?q=…&limit=25`, keeps
results in the set that pass the price rule and puts routed tools first.
Search results already carry each tool's parameters (`input`), so one request
answers the call; 8 tools came to 5–15 KB in the spike. Catalog reads are free
and need no token.

When the query is empty, or the search keeps nothing, the tool returns the
set's routed tools instead, those of `platform` when it is given, from the
stored platform lists. The 69 routed tools cover the common jobs, so the
agent always gets somewhere to start.

### 4.2 `treg_call`

Calls one treg tool.

Input:

- `id`: a tool id from `treg_find_tool`.
- `query`: optional JSON text of an object of query parameters.
- `body`: optional JSON text of the request body.
- `maxItems`: optional integer, 1–50, default 10: the most items kept in
  any list in the answer.

Output:

- `status`: the HTTP status.
- `result`: the answer as JSON text, shaped as below and cut to 48 KiB so
  the run's output stays under the platform's 64 KiB limit.
- `omittedItems`: how many list items `maxItems` removed, 0 when none.
- `truncated`: true when `result` was cut at 48 KiB.
- `costUsd`: what treg charged, from `X-Treg-Cost-Micro`.
- `callId`: treg's `X-Treg-Call-Id`, for support and for reading a stored
  answer again.
- `servedBy`: the provider that answered a routed call (`X-Treg-Served-By`),
  or empty.
- `error`: empty, or a short reason: `not_in_set`, `over_price`,
  `invalid_json`, `treg_refused` (a refusal with `X-Treg-Error: 1`, with
  treg's code), `provider_error` or `pending`.

The extension refuses before calling when the id is not in the set, the
listed price is above $0.25, or `query` or `body` isn't a JSON object. Each
request carries:

- `X-Treg-Token`: the operator's token (§7).
- `X-Treg-Meta: installation=<installationId>` from the run envelope, never
  from the input (§6).
- `X-Treg-Route-Max-Cost: 0.25`.
- `Idempotency-Key: <runId>`: a retried attempt of the same tool run returns
  treg's stored answer and is not charged again. In the spike the repeat came
  back with the same call id, `replay: true` and $0. A call that fails frees
  its key, so a corrected retry is a new call.

**Shaping the answer.** treg's answers are often far larger than an agent
should read: a Maps search came back at 409 KB, and a company's job openings
at 114 KB (§10). Before returning, the extension:

1. Drops `raw` from a routed answer. It repeats `output` in the provider's
   own shape, and was about half of every routed answer in the spike.
2. Keeps from `_treg` only what the agent acts on: `served_by`, `outcome`,
   `tried` (provider, outcome, charge), `charged_micro`, `capped`, `advice`,
   `domain_match`, `verification` and `ignored_filters`. `dropped`, the
   providers a route didn't try and why, can run to dozens of lines.
3. Removes null and empty values.
4. Keeps the first `maxItems` items of every list and counts the rest in
   `omittedItems`.
5. Cuts what is left at 48 KiB and sets `truncated`.

On the Maps answer, steps 1–4 with 10 places gave 16.6 KB; with 20, 33 KB. A
direct call's answer has no `output`/`raw` split and goes through steps 3–5.

treg keeps a provider's answer, readable for free at
`GET /calls/<call id>/result` with `offset` and `limit`, but for a routed
call only each provider's raw answer is stored, not the normalized `output`.
v1 doesn't page through it: the agent narrows its request or lowers
`maxItems` instead.

A provider's 4xx is returned as it came, uncharged, and the agent should fix
its request rather than try another provider. treg's own input checks answer
the same way and say what is missing: a Maps search sent with `query` instead
of `q` got a free 422 `identity_incomplete` naming `{q}`. A 429 or 5xx is returned with
`provider_error`; for a routed call treg has already tried the next provider.
An asynchronous provider that is still running after treg's 60 seconds
returns `pending` with its `callId`; v1 does not poll it, and the agent is
told not to call again.

### 4.3 What the agent is told

The tool descriptions carry the rules treg gives agents, briefly:

- Describe the job to `treg_find_tool`, prefer a routed tool, and send what
  you know about the subject (an email, a domain, a LinkedIn URL).
- A found email or phone is a best match, not a confirmed one, whatever
  the answer's own `verified` or `confidence` says. In the spike a made-up
  name at stripe.com came back as `zp@stripe.com`, confidence 0.9,
  `verified: true`; `treg.people.email.verify` then answered `catch_all`,
  `valid: false` (§10). Verify every address before a job sends to it, treat
  `catch_all` as unconfirmed, and read `_treg.advice` and `_treg.domain_match`.
- Never repeat the same find: every hit is billed, repeats included.
- Write what you learned to records as usual; treg's answer is not stored.

## 5. Spending

The limit is $0.25 per call, enforced twice:

1. **The listed price.** `treg_find_tool` hides, and `treg_call` refuses, an
   endpoint whose catalog price is above $0.25. For an endpoint priced per
   row or per target, that is the unit price; the header below bounds the
   total.
2. **The ceiling header.** `X-Treg-Route-Max-Cost: 0.25` on every call.
   Confirmed in the spike (§10):
   - A direct call whose price is above the ceiling is refused before the
     provider is called: 402 `route_max_cost` with the estimate, nothing
     charged.
   - On a routed call the ceiling bounds the whole waterfall, misses
     included. A provider that would push the total past it is **skipped**
     (`outcome: skipped`, "would exceed max cost"), not called and not
     charged, and the route goes on to the next. When none is left, the
     answer is a 200 miss with `capped: true`. So the few providers above
     $0.25 inside routes need no exclusion.

At $0.25, 58 of the set's 1,538 priced direct endpoints are refused, every
routed tool keeps working, and `treg.people.phone.find` keeps 20 of its 26
providers. Half of the set's endpoints cost $0.0025 or less.

Tools priced per result (rows) can be dearer than their headline: the agent
sets `limit` low, and the ceiling refuses a page that would cost more.

There is no budget per workspace in v1. If one is needed, treg's budgets per
tag (`PUT /orgs/{org}/budgets/installation/<id>`, daily or monthly) work on
the tag §6 already sends, with no extension change.

## 6. Cost tracking

treg's ledger is the record. Every call carries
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

Retainer stores no cost in v1, as with Exa today. `treg_call` returns
`costUsd` and `callId`, so the agent can say what a call cost.

## 7. Credentials and setup

- **The token.** An agent token of Retainer's treg team
  (`treg org agent-new retainer`), set by the operator as `TREG_TOKEN`. The
  launcher passes it only to the `treg` bundle's runs, as it passes
  `EXA_API_KEY` only to `enrichment` (`launcher/docker.ts:456`). On hosted,
  the runner function's environment carries it for the `treg` job only, as
  it carries `EXA_API_KEY` for `enrichment` (§8). A separate agent token makes Retainer's calls
  appear under their own name in treg and can be revoked alone.
- **Not configured.** Without `TREG_TOKEN`, setup fails with
  `provider_not_configured` and both tools return it, as the enrichment
  extension does without an Exa key. Self-hosted deployments can leave the
  extension uninstalled.
- **Install.** An admin installs **treg** from Extensions. The install notice
  says what leaves the workspace: whatever the agent puts in a call, such as
  names, email addresses, domains and profile URLs, goes to treg and the
  provider that serves it. The extension has no settings in v1.
- **Egress.** Runs reach `treg.to` only. Hosted job functions have open
  egress today (extensions-lambda.md §4).

## 8. Hosted rollout (`retainer-cloud`)

- The bundle is `treg`, within the 12-character limit for hosted bundle names.
- Add a `TREG_TOKEN` GitHub environment secret, required when
  `EXTENSION_BUNDLES` contains `treg`, and apply the same value locally as
  `TF_VAR_treg_token` before publishing, as `EXA_API_KEY` works today
  (`retainer-cloud/docs/extensions.md`). The token is captured in each
  immutable runner version, so a rotation is applied before the next release
  and the old token stays valid while installations still run older versions.
- Add the bundle to `EXTENSION_BUNDLES`, pin its registration and function
  IDs in `RUNNER_BUNDLES`, and run `deploy-aws.yml`.
- Top up the treg team's balance and turn on automatic top-ups, so a dry
  balance doesn't stop every workspace's calls at once (402
  `insufficient_balance`).

## 9. Tests

- **Unit:** the set from fixture platform pages (own-account, actions,
  over-price endpoints and the map-based jobs and endpoints excluded, the
  id rule for `maps`, `places` and `coordinates`, and a Maps call refused as
  `not_in_set`); routed tools first; refusals before a call
  (`not_in_set`, `over_price`, `invalid_json`); the headers on every call,
  with the tag from the envelope; `Idempotency-Key` equal to the run id
  across attempts; shaping (`raw` and `_treg.dropped` removed, nulls
  removed, lists cut to `maxItems` with `omittedItems`, truncation at
  48 KiB) on the spike's recorded answers as fixtures; the routed-tool
  fallback for an empty or fruitless search; mapping of treg's refusals and
  provider errors; `provider_not_configured`.
- **Integration:** an installed treg extension's tools are pinned in a new
  chat session; a job plan using `treg_call` can be approved and run against
  a fake treg server.
- **Live, on staging:** with Retainer's agent token, one routed call
  (`treg.companies.enrich`), one direct call and one refused over-price call
  through the deployed extension; check the charges in treg's ledger under
  the installation's tag.

## 10. Spike results

Run on 2026-12-11 with the treg CLI on a development treg team, before any
Retainer code. Eleven calls, six of them charged, $0.048 in all.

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

Calls 4 and 5 used Google Maps search, which the set no longer includes
(§3); their findings on input errors, replay and answer size still apply.

What changed in this spec because of them:

- The open question on the ceiling is closed (§5): routes skip providers
  above it, so no provider exclusions.
- `treg_call` shapes answers and takes `maxItems` (§4.2). A 48 KiB cut alone
  would have returned a broken fragment of the Maps answer.
- `treg_find_tool` reads parameters from the search results, guides queries
  toward the job, and falls back to the routed tools (§4.1).
- The agent's rules say a find's own `verified` flag is not proof (§4.3).

## 11. Open questions

- **treg's per-token tool allow-list** (`tool_access`) is documented for a
  team's own tools only. v1 doesn't rely on it; the extension enforces the set.
- **Answers the agent wants whole.** A page extract or a long job list can be
  cut at 48 KiB even after shaping. If agents keep hitting `truncated`, a
  later version can page through the stored answer, or keep shaped answers
  in the run's file storage.

## 12. Later

- Spend in the app: a usage table for external calls, filled from each
  call's `X-Treg-Cost-Micro` and `X-Treg-Call-Id`, next to `ai_usage`, with
  prices on model tokens too.
- Budgets per workspace on treg's tag budgets.
- Sources a workspace admin can turn off.
- Moving Company Enrichment from Exa onto treg, which serves Exa's company
  and people search among others.
