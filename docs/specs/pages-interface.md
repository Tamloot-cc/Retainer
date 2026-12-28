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

Every write needs only the `write` scope: nothing here checks trust or waits for
a person ([decision](pages-agent-first.md#2-decided)). It is recorded as the
caller's own.

| Request | Body or query | Notes |
| --- | --- | --- |
| `GET /pages` | `deleted`, `record`, `cursor`, `limit` | `deleted=true` lists what can still be restored. `record` lists the pages that fit it, each with its open `link` or null. Every page has `linkCount` and `submissionCount` |
| `POST /pages` | `title`, `html`, `object`, `fields`, `record`, `publish` | 201; `Idempotency-Key`; returns `preview` and `warnings` |
| `GET /pages/:id` | `include=source`, `version`, `offset`, `length` | The draft, or the version named. `nextOffset` is where the next part starts |
| `PATCH /pages/:id` | `revision` and the changes: `html` or `edits`, `title`, `object`, `fields`, `record`, `publish` | 409 `page_changed` with the current `revision`; 422 `page_edit_failed` names the edit |
| `POST /pages/:id/preview` | `record`, `version` | Read scope. 201; the URL works for 15 minutes; returns the exact `data` and the `empty` fields |
| `POST /pages/:id/publish` | `revision` | Returns `linkCount`; safe to retry |
| `POST /pages/:id/use-version` | `version` | Shows an earlier version on every link and leaves the draft alone |
| `POST /pages/:id/share` | `record`, `existing` | Returns `url` and `data`. The same page and record give the same address. With `existing`, 409 `page_link_closed` instead of making a link. Publishes a page that never was; 409 `page_not_published` when it is unpublished |
| `POST /pages/:id/unpublish` | none | Pauses every link |
| `DELETE /pages/:id`, `POST /pages/:id/restore` | none | Deletion returns `affected`, `restoreBy` and `undo`; 410 `restore_expired` after 30 days |
| `GET /pages/:id/links` | `query`, `cursor`, `limit` | Never a URL. `query` is part of a record's name. `lastAnswerAt` says when it was last answered |
| `POST /page-links/:id/stop` | none | Permanent |
| `GET /page-submissions` | `page`, `version` (with `page`), `link`, `record`, `deleted`, `cursor`, `limit` | The first three answers, shortened |
| `GET /page-submissions/:id` | none | Every answer, and what the page's fields held when it arrived |
| `DELETE /page-submissions/:id`, `POST /page-submissions/:id/restore` | none | As for pages |

- **Names.** Send an object or field by API name. Pages stores its stable
  identity and answers with today's name. `dataNames` lists the fields whose
  name in `window.retainer.data` is an older one.
- **Problems with an object, fields or a record** are a 422 that names each one.
- **Cursors** belong to their filters. Unknown query parameters are refused.
- **Without an origin**, preview, publish and share answer 422
  `pages_not_configured`. Drafts, stopping a link and saved answers keep working.
- **Answers are untrusted text.** Show them as text, in agent results too.

## 2. Public host

`createPagesApp({ sql, origin, appOrigin, clientIp })` in
`packages/server/src/api/pages-host.ts` serves these routes and a 404 for
anything else.

| Request | Result |
| --- | --- |
| `GET /p/:token` | The published document with the record's values now, and a new handle. Writes nothing |
| `GET /preview/:token` | The preview's document. Only `appOrigin` may frame it |
| `POST /r/:handle/submit` | Saves the answers |
| `POST /preview/:token/submit` | Shows the answers and saves nothing |
| `GET /thanks` | The confirmation |

- **Response format.** A request whose `Accept` has `text/html` without
  `application/json` is a native form: it gets a 303 to `/thanks`, or an HTML
  page with guidance. Any other gets JSON.
- **Failures** carry `error.details.next`: `retry` the same answers, `change`
  them, or `reopen` the link. Unknown, stopped, paused and deleted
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
  tasks or chat. An unattended CLI window records a notice for each change.
- **Capability.** `retainerHostedCapabilities.pages` is 1 in
  `packages/server/package.json`. The hosted deploy refuses to enable Pages
  without it.
