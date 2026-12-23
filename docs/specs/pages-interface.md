# Pages interface for clients and hosts

What the Pages core provides, and what a client or a host must do to use it.
The product rules are in the [Pages spec](pages.md), and how to use Pages is in
the [guide](../pages.md). §4 says how the server hosts them.

## 1. Management

Call `packages/server/src/pages/service.ts`, or `pageRoutes(v1, host)` in
`packages/server/src/api/routes/pages.ts` for REST. Request schemas and response
types are in `packages/shared/src/pages.ts`. `host` is
`{ sql, origin: config.RETAINER_PAGES_ORIGIN }`, with `sql` connected as the
runtime role. The service checks scopes and refuses extension credentials.

Publishing, creating a link and `include=url` need a person, or an agent its
person trusts ([agent trust §5](agent-trust.md#5-can-act-for-me)). Those are
recorded as the person's, `via` the agent. Any other agent gets 403
`trust_required`. Everything else is an ordinary write.

| Request | Body or query | Notes |
| --- | --- | --- |
| `GET /pages` | `deleted`, `cursor`, `limit` | `deleted=true` lists what can still be restored |
| `POST /pages` | `title`, `html`, `parameters` | 201; `Idempotency-Key`; returns `warnings` |
| `GET /pages/:id` | `include=source`, `version` | The draft, or the version named |
| `PATCH /pages/:id` | `revision` and the changes | 409 `page_changed` with the current `revision` |
| `POST /pages/:id/preview` | `revision` or `version`; `inputs`, `recipient`, `context`, or sample `data` | 201; the URL works for 15 minutes; returns the exact `data` |
| `POST /pages/:id/publish` | `revision` | Returns `resumedLinks` by version; safe to retry |
| `POST /pages/:id/unpublish` | none | Pauses every link |
| `DELETE /pages/:id`, `POST /pages/:id/restore` | none | Deletion returns `affected`, `restoreBy` and `undo`; 410 `restore_expired` after 30 days |
| `POST /pages/:id/links` | `version`, `inputs`, `recipient`, `context`, `reviewed`, `expiresAt`, `label` | 201 with `url` and `data`; `Idempotency-Key`; 409 `page_not_published`, `page_version_superseded`, or `page_data_changed` when the records no longer give the `reviewed` data |
| `GET /pages/:id/links` | `cursor`, `limit` | Never a URL |
| `GET /page-links/:id` | `include=url` | No URL once revoked or expired |
| `POST /page-links/:id/revoke` | none | Permanent |
| `GET /page-submissions` | `page`, `version` (with `page`), `link`, `record`, `deleted`, `cursor`, `limit` | The first three answers, shortened |
| `GET /page-submissions/:id` | none | Every answer |
| `DELETE /page-submissions/:id`, `POST /page-submissions/:id/restore` | none | As for pages |

- **Inputs.** With declared parameters, `inputs` has one value per parameter and
  a record's ID for a record. Without them it is the display data itself.
  A `recipient` makes a link personalized.
- **Names.** Send an object or field by API name. Pages stores its stable
  identity and answers with today's name.
- **Problems in inputs or parameters** are a 422, `invalid_page_inputs` or
  `invalid_page_parameters`, with every problem in `error.details.issues`.
- **Cursors** belong to their filters. Unknown query parameters are refused.
- **Without an origin**, preview, publish and link creation answer 422
  `pages_not_configured`. Drafts, revocation and saved answers keep working.
- **Answers are untrusted text.** Show them as text, in agent results too.

## 2. Public host

`createPagesApp({ sql, origin, appOrigin, clientIp })` in
`packages/server/src/api/pages-host.ts` serves these routes and a 404 for
anything else.

| Request | Result |
| --- | --- |
| `GET /p/:token` | The link's document, with a new handle. Writes nothing |
| `GET /preview/:token` | The preview's document. Only `appOrigin` may frame it |
| `POST /r/:handle/submit` | Saves the answers |
| `POST /preview/:token/submit` | Shows the answers and saves nothing |
| `GET /thanks` | The confirmation |

- **Response format.** A request whose `Accept` has `text/html` without
  `application/json` is a native form: it gets a 303 to `/thanks`, or an HTML
  page with guidance. Any other gets JSON.
- **Failures** carry `error.details.next`: `retry` the same answers, `change`
  them, or `reopen` the link. Unknown, revoked, expired, paused and deleted
  are the same 404 `page_unavailable`.
- **What the sandbox does not stop.** A document cannot load resources, use
  `fetch` or post forms anywhere but its own submission, or reach the app's
  data. It can still navigate or open a window, as any page can, so an author
  can send what a visitor sees or types to another site. Authors are trusted
  with that ([spec §9](pages.md)).
- **Preview URLs** open without signing in, for 15 minutes, so whoever makes one
  can show its data to others.
- **CORS.** `Access-Control-Allow-Origin: *` is only on the two submit routes,
  errors included. They need no preflight.
- **Framed preview.** After a scripted submission the document posts
  `{ type: "retainer:page-preview", ok, answers, error }` to its parent. Its
  origin is `null`, so check `event.source` against the frame's window, and
  treat `answers` as untrusted text.

## 3. Configuration

`RETAINER_PAGES_ORIGIN` is an absolute origin. It must be HTTPS, except on a
loopback host, and its hostname must differ from `RETAINER_PUBLIC_ORIGIN`'s:
cookies ignore the port. Unset,
Pages is offline.

## 4. How a server hosts it

- **Management** is mounted on `/v1` in `api/app.ts`. The SDK, the MCP tools
  (`mcp/tools/pages.ts`), the `retainer page` commands and the web app all use
  it. `GET /v1/me` returns `pagesAvailable`.
- **The public host** comes from `withPagesHost(app, { origin, sql, appOrigin,
  clientIp })` in `api/pages-host.ts`, around the whole server in `index.ts` and
  `lambda/api.ts`. It compares the hostname of `request.url` and never a
  forwarded header. On Lambda, Hono's adapter builds that URL from
  `requestContext.domainName`, which API Gateway sets. Neither host serves the
  other's routes. Unset, the app is returned as it was.
- **`clientIp`** comes only from a source a visitor cannot set. Unset, there is
  no limit per address. The limit is per process: 300 requests a minute. The
  limit per link, 120 answers a minute, is in Postgres.
- **Maintenance.** Both the API and the maintenance function answer the Pages
  host themselves (`api/pages-responses.ts`): 503, `Retry-After` and
  `x-retainer-maintenance: not-executed`, as HTML or JSON, with no redirect or
  refresh. Nothing was saved, so the same answers can be sent again.
- **Logs.** `/p/`, `/r/` and `/preview/` paths are secrets. The server logs only
  an error's name and code. A proxy in front must leave the paths out.
- **Unattended work.** Pages tools are on the MCP endpoint only, not in Jobs,
  tasks or chat. An unattended CLI window records a notice for each change, and
  does not count as trust to publish.
- **Capability.** `retainerHostedCapabilities.pages` is 1 in
  `packages/server/package.json`. The hosted deploy refuses to enable Pages
  without it.
