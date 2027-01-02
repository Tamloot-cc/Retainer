# Retainer web app

Status: implemented. This document describes the web app as it is today; the
specs it links record how each part was decided. [DESIGN.md](DESIGN.md) holds
the visual rules.
Read `ARCHITECTURE.md` first; this document uses its section numbers.

Retainer is used by agents through REST and MCP. The web app is for the
people those agents work for. It does the jobs only a person can do and lets
them see what the agents remembered and why. It is not a CRM front end:
its only dashboards are ones the agent drafts and a person saves (5.11).
Email comes in through extensions (Gmail), not the web app. People can chat
with the workspace agent (5.10), whose avatar is the Retainer mark ([assistant avatar spec](docs/specs/assistant-avatar.md)).

---

## 1. Decisions

| Decision      | Choice                                                                                                                                             |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Package       | `packages/web`, the private (unpublished) `@retainer/web`, **MIT**                                                                                 |
| Data source   | `@retainer/sdk` over the REST API only. Never imports `packages/server`                                                                            |
| Data model    | Every list, form and filter is built at runtime from `GET /v1/schema`; nothing is written per object                                               |
| UI kit        | Own components on Radix primitives and Tailwind CSS 4 (Button adapted from shadcn/ui), React 19                                                    |
| App shape     | Single-page app built with Vite; TanStack Router for routes, TanStack Query for server state                                                       |
| Hosting       | Static files served by the Retainer server at `/app`, same origin as the API, so the image stays one process and there is no CORS                  |
| Auth          | Key mode: a person signs in with their own `user`-actor API key, turned into an httpOnly cookie. Accounts mode: Google, Microsoft or a passkey (4) |
| Twenty        | A behaviour reference only. No Twenty code is copied or translated (2)                                                                             |
| First screens | Retainer's own: the review inbox, then records with provenance, facts and events                                                                   |

### Why a single-page app and not Next.js

Retainer has no use for server rendering: every screen is behind sign-in and
reads a JSON API. A Next.js server would be a second runtime to deploy next to
the Retainer image and a second place for the API key to live. A static build
served by the existing Hono server keeps self-hosting at one container.

---

## 2. Licensing rules

`packages/web` is MIT, like `shared`, `sdk` and `mcp`.

- **No server code.** `packages/web` depends only on `@retainer/shared`,
  `@retainer/sdk` and third-party packages. Types the UI needs from a
  response (the review queue, a presented record) move to `@retainer/shared`
  or the SDK; they are never imported from `packages/server`.
- **No Twenty code.** `twenty-front` is AGPL-3.0, and Twenty's application
  exception covers apps that call its APIs, not code taken from it. People
  may read Twenty to learn how a field type behaves (what an emails input
  does with additional values, how a relation picker searches). They must
  not paste, port or translate its files, and no file in `packages/web` may
  be written with a Twenty file open as the template. Section 6 names what
  to read for each type.
- **MIT sources may be copied** with their notice kept: shadcn/ui, and Comp
  AI CRM's `packages/ui` (`github.com/trycompai/crm`, MIT). Copied files keep
  a header naming the origin, and `packages/web/THIRD_PARTY.md` lists them
  with the upstream license text.
- Serving the built files from the AGPL server is aggregation; it does not
  change either license.

---

## 3. Package layout

```
packages/web/
  index.html
  vite.config.ts
  vitest.config.ts
  THIRD_PARTY.md
  src/
    main.tsx            router, query client, session, schema query, ⌘K, theme
    style.css           Tailwind theme tokens, light and dark
    api/                SDK client, session transport, workspace context, scope checks,
                        the /account client and Better Auth's browser client
    accounts/           accounts mode: sign-in, first run, invitations, settings, your account,
                        connecting an app over OAuth and the connected apps lists
    auth/               key-mode sign-in screen
    fields/             one folder per field type (6), shared code in common.tsx
    provenance/         actor badges, sourced values, pending markers
    routes/             the screens (5), grouped: records/, views/, events/, calendars/, review/,
                        automations/, agents/, jobs/, voice-agents/, agent/ (chat), builds/, dashboards/, pages/,
                        recordings/, schema/, extensions/, briefing/
    ui/                 the only source of UI (8): shell, data grid, sheet, popovers
```

The Vite dev server proxies `/v1`, `/auth`, `/account` and `/health` to
`pnpm dev`, so development is same-origin too.

---

## 4. Sign-in and permissions

### 4.1 Who a person is

Retainer knows callers only by API key (7). Each person gets their own key
from the operator CLI, with a `user` actor:

```sh
retainer-ops key create --workspace acme --name "Maayan (web)" \
  --actor user:maayan --scopes read,write,admin
```

A shared key for several people is not supported: writes, accepted
assertions and approvals must name the person who made them (rule 2.3).

### 4.2 Session cookie (new server routes)

| Route                  | Does                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `POST /auth/session`   | Takes `{ key }`, checks it through `retainer_lookup_api_key`, sets the cookie and returns the same body as `GET /v1/me` |
| `DELETE /auth/session` | Clears the cookie                                                                                                       |
| `GET /v1/me`           | The caller's workspace (`id`, `name`, `slug`), actor and scopes. Works with a bearer key or the cookie                  |

- The cookie is `retainer_session`, `HttpOnly`, `Secure` (except on
  localhost), `SameSite=Strict`, `Path=/`, 30-day `Max-Age`. Its value is the
  key itself: the authentication middleware already looks a key up on every
  request, so revoking the key ends the session at once and no session table
  is needed.
- `authenticate` accepts the bearer header or the cookie. When both are
  present, the header wins.
- Cookie-authenticated `POST`, `PATCH` and `DELETE` requests must carry
  `X-Retainer-Client: web`, or they get `403 csrf`. Bearer requests are
  unaffected.
- The key is typed once on the sign-in screen and sent to `POST /auth/session`.
  The app never stores it in `localStorage`, `sessionStorage` or memory after
  that call.
- In accounts mode people sign in with an account instead of a key (4.4).

For TLS termination at a reverse proxy, set `RETAINER_PUBLIC_ORIGIN` to the
external origin (for example `https://retainer.example`). CSRF checks compare
the browser Origin to this configured value; forwarded headers are not trusted.
The setting also controls the cookie's public host and Secure handling.

### 4.3 What the UI shows by scope

The server enforces scopes. `admin` implies `read`, `write` and
`schema:write`; UI checks use these effective scopes. The web app additionally
restricts every mutation to a `user` actor. This UI restriction does not change
which actors the REST and MCP APIs allow to edit or retract data.

| Action                                                                 | Needs                             |
| ---------------------------------------------------------------------- | --------------------------------- |
| Browse records, facts, events                                          | `read`                            |
| Edit fields, retract facts and events, accept or reject pending values | `write` and a `user` actor        |
| Create, delete and merge records; dismiss merge suggestions            | `write` and a `user` actor        |
| Approve or reject schema changes                                       | `admin` and a `user` actor        |
| Apply a template                                                       | `schema:write` and a `user` actor |

A key with a non-`user` actor can sign in read-only, with a banner saying
why actions are missing.

### 4.4 Accounts mode

When the server runs in accounts mode
([accounts spec](docs/specs/accounts-and-access.md)), people sign in with Google,
Microsoft or a passkey and have a role in each workspace. The sign-in page asks
`GET /account/providers` which of Google and Microsoft are on, and shows a
button for each. The button for the way this browser last signed in says "Last
used", read from the `retainer.last_sign_in` cookie the server sets. The app finds out at startup:
`GET /account` answers `404` in key mode, `401` to someone signed out, and the
person otherwise.

- **Addresses.** A workspace's pages live under `/app/w/<slug>/`; the router's
  base path is read from the address once. Switching workspaces is a full page
  load, so nothing cached crosses over and a tab stays on its workspace.
  `/app/` opens the last workspace used, or the first-run screen ("Name your
  workspace") for someone with none. `/app/account`, `/app/invite/<token>`
  and the OAuth pages are outside any workspace.
- **Requests.** The SDK client sends `X-Retainer-Workspace` with the
  workspace's ID. Inside a workspace the `Session` is the same as in key mode,
  with the person's role as scopes, so `canMutate` and the table above apply
  unchanged.
- **Settings** (`/app/w/<slug>/settings`) and **Your account** (`/app/account`)
  follow the accounts spec 5.1. Settings has tabs: Workspace, Memory,
  Connections, Recording, Schema (5.7), Extensions (5.9) and Organization.
  Schema and Extensions keep their own addresses and show in key mode too. Screens show only what the person can do; the
  server checks every action again. Organization owners and admins delete the
  workspace from Settings, Workspace, by typing its name. That tab also lists
  workspace members. Settings, Connections shows the workspace agent's WhatsApp
  connection when offered. Workspace admins also see the workspace's phone
  numbers with the automation that answers each, API keys and connected apps.
  Numbers are read-only there: the operator adds them, and an automation's
  Setup chooses who answers. Your account lists the signed-in person's connected apps and CLI
  logins. Each of their own connections has a **Can act for me** switch; the
  WhatsApp one is off until they turn it on.
- **Settings, Recording** (admins; in key mode an admin key's Settings page
  shows the same panel): Record meetings on or off, with where the audio goes
  to be written out (or that this server stores it without text), the event
  type recordings become and any problem with it, and Keep audio (forever, 30
  or 90 days) ([recording spec](docs/specs/recording.md) §6.3, §11). The
  AI notes section maps fields for each recording event type, chooses where
  new people go and saves standing instructions. On the event page, notes
  appear above the transcript with their status, cited facts and new people.
- **Connecting an app** (accounts spec 4.7). An app such as Claude sends the
  browser to `/app/oauth/sign-in`, which signs the person in if needed and
  continues the authorization, then to `/app/oauth/consent`. That page names
  the app, lists the person's workspaces with their role in each, and shows
  what the app could do in the one picked, which is the app's scopes capped by
  that role. The **Can act for me** switch (`accounts/trust.tsx`) is on by default for an
  Editor or Admin, there and on the CLI login page. Allowing with it on asks for
  a passkey, or a recent sign-in. Any app can register under any name, so the page also names the
  site Allow sends the person back to (the signed `redirect_uri`'s host).
  Allow posts the choice to `POST /account/oauth/consent`. No other
  site may frame `/app` (`frame-ancestors 'none'`), so the consent page cannot
  be clickjacked. `/app` sends only its origin as `Referer`
  (`Referrer-Policy: strict-origin`), so an OAuth page's long address doesn't
  push a request past API Gateway's 10 KB header limit.
- Better Auth's browser client and the passkey plugin load only in accounts
  mode.

---

## 5. Screens

URLs hold all list state (filters, sort, cursor, open tab), so a copied
address reproduces the view.

### 5.1 Sign in — `/app/sign-in`

One field for the key, one button. Errors from `POST /auth/session` are shown
as the server words them.

### 5.2 Review inbox — `/app/review`

The dedicated destination for decisions that need a person. Source: `GET /v1/review`
and `GET /v1/schema/changes?status=proposed`.

A queue filter at the top lists the categories that have items, with a total
for each from the server. It opens on **All**, which shows up to five items of
each category with **View all** for the rest; choosing one category pages
through it. Each category starts with a line on what the person can do. They
stay separate because accepting a value, approving a type or field change,
comparing duplicates and checking a conversation are different decisions with
different permissions.

Every item is one card with the same parts: a header (an icon or the
selection checkbox, a title, who or what it came from and when, as relative
time with the full date on hover, and a status badge), a body (what would
change and why), and, for people who can act, a footer holding the actions,
with the primary one last.

The inbox uses the same readable scrolling layout as Home. Current and
proposed values have explicit labels, placed side by side on larger screens
and stacked on phones. Actions have touch-sized targets; long values and
participant handles wrap. Keyboard hints appear only on desktop and only
where they apply. The page stays at its introduction on load; explicit
keyboard movement scrolls the focused item into view.

In Simple, Home previews the same sources with individual decisions and Show more per source, followed by Today’s calendar and a Recent activity link. Standard Home and the inbox share a **Home views** switch: **Needs review**, with its
count, and **Activity** (5.3c). Explicit category and assertion links open that
category. A suggested merge shows its reason (including **shared domain**) as
quiet text.

The badge on Home in the sidebar totals every category. Each category has its own cursor
and Next page and First page controls (9.1); no category may
silently truncate outstanding items. Counts and pages reflect live data and
are refreshed after decisions. A record links to a review item using its
assertion ID in the URL; the inbox fetches that item directly even when it
is outside the loaded page.

Categories (existing `tab` URL values remain compatible):

1. **Proposed updates** (`pendingAssertions`). Suggested changes to record details. One row per pending assertion: record label and
   object, field label, **current value → proposed value** rendered with the
   field type's display (6), who proposed it (actor badge, 7), the reason in
   plain words, confidence, `observedAt`, and the source event's type, title
   and date with a link to it (5.6).

   | `reason`          | Shown as                                                           |
   | ----------------- | ------------------------------------------------------------------ |
   | `outranked`       | "A person or integration already set this field"                   |
   | `low_confidence`  | "The agent is not sure enough to apply this automatically"                       |
   | `unique_conflict` | "Another record already has this value" with a link to that record |

   Accept and Reject per row (`POST /v1/assertions/:id/accept` · `/reject`),
   and for a selection of rows. Accepting writes as the signed-in person
   (rule 2.3), preserving the original `observedAt` and source. Acceptance
   does not promise that the proposed value becomes current: inspect the
   returned per-field outcome and record. If a newer human value still wins,
   show "Accepted; a newer value remains current" and the current value.
   A unique conflict leaves the item pending and shows the conflicting record
   when available. A `409 not_pending` removes the row with a note that it is
   no longer pending. Deleted sources, deleted fields, merged records and
   values that no longer validate show the server error and refresh the item;
   they must not be presented as successful decisions.

   Bulk review calls the existing single-item routes with bounded concurrency.
   Results are independent, not atomic: report success or failure per item,
   keep failed pending items selected, and retry only failures. Never replay
   successful decisions automatically.

2. **Structure changes** (`schema`). Changes to record types and fields. Each proposed change is
   titled with what it does ("Rename Engagement to Project", "Add Renewal
   date to Company"), with the proposing actor, time and number of
   operations. The agent's reason is quoted under "Why", and a change the
   schema engine marks destructive carries a warning. The card is built
   from the engine's diff (`operations`), not by replaying the request, so
   it shows the change's net effect: objects and fields are matched by
   universal ID, on the server, which also gives each step the labels to
   show, so the card never matches names against the schema it has. It
   groups the steps by object and then by field, each marked New,
   Edited or Deleted, and every property shows its value before the change
   struck through beside the one after ("Name: ~~Engagement~~ → Project";
   API names in monospace). A new field lists its API name, whether it is
   required, unique, filterable and searchable, and its settings (options,
   what a relation links to). Approve and Reject for `admin` keys
   (`POST /v1/schema/changes/:id/approve` · `/reject`). Approving refreshes
   the cached schema (6.3). An approval that no longer validates shows the
   engine's reason and links the records in the way (`recordIds`), such as
   those still holding an option being removed.

3. **Possible duplicates** (`mergeSuggestions`). Records that may describe the same thing. One card per pending pair from the consolidator:
   the reason, the object and both records' labels (`records` on each
   suggestion, resolved through `references()`). "Compare and merge" opens
   the merge dialog (5.4a) for the pair, which also offers "Not duplicates"
   (`POST /v1/review/merges/:id/dismiss`).

4. **Deletion requests** (`deletionRequests`). Records an agent or the CLI
   asked to delete. One card per request: who asked and when, the reason, the
   records, and the related records that would go with them (each card loads
   `GET /v1/deletion-requests/:id`). Delete or Decline decides the whole
   request. If anything changed since the request, the card says so; if it
   changed since the page loaded, approval fails and asks for another look.
   The direct link, `/app/deletion-requests/:workspaceId/:id`, shows the same
   card.

5. **Participant issues** (`unresolvedParticipants`). Participants whose matching record was deleted. Handles from logged events that match only
   a deleted record (1.2). Read-only in v1, with links to the event.

6. **Questions** (`jobQuestions`, when Jobs are available). What a job asked a
   person. Its options are buttons, and **Answer in your own words** opens a
   box. The answer goes to the job's next run; until that run reads it, **Undo**
   takes that answer back (`DELETE /v1/review/requests/:id/answers/:answerId`). The job's page and
   the direct link, `/app/review/questions/:id`, show the same card.

### 5.3 Object list — `/app/o/:object`

One route for every object. Source: `POST /v1/objects/:object/query`.

- A full-width, spreadsheet-style grid with a sticky header and a sticky
  label column.
- Columns come from the object's fields in schema order. The label field is
  first and pinned. Inverse relations and `json` fields are hidden by
  default. The column menu shows, hides and reorders the rest; headers can
  also be dragged to reorder and their edges dragged (or arrow-keyed) to
  resize. Order and widths are saved per object in `localStorage`
  (`retainer:columns:v2:…`, migrating the v1 visible-columns list).
- Filters are offered for `isFilterable` fields only, with the operators
  each type supports (6). Each active filter is a removable chip in the
  toolbar; several chips are ANDed. The URL filter is read as one flat AND:
  parts the chips can't express (`or`, `not`) show as "Custom filter" chips
  and stay in place while other chips are added, replaced or removed.
- Click a sortable header to sort ascending, descending, then off. The Sort
  menu also offers Updated and Created.
- Table row height is a personal browser preference per workspace and object,
  separate from saved views: Compact (default) shows one line; Expanded gives
  text fields up to two lines. Other values keep their compact layout. Text
  truncation follows the column width rather than a character limit.
- Cursor pagination with `limit` 50. A footer shows the row range out of
  the total the view matches ("51–100 of 230") and Previous/Next; Previous is
  remembered for pages reached in this visit, otherwise it returns to the
  first page.
- Under the rows, each column's footer offers **Calculate**: empty and not
  empty (count or percent) for every column, unique values for scalar,
  select and many-to-one relation columns, sum and average for number and
  money, min and max (earliest and latest for dates). They come from
  `POST /v1/objects/:object/aggregate` with the list's filter, so they cover
  every matching record, not the page; "empty" counts the same records as
  the `isNull` filter. Money in more than one currency shows "mixed
  currencies" rather than a sum. The chosen calculations are saved with the
  column preferences.
- With `write` and a `user` actor, each row has a checkbox, and the header
  box selects the page. Selecting replaces the filter bar with the count and
  its actions: **Delete…** for any number, **Merge…** when exactly two are
  selected (the merge comparison of 5.4a). The delete warning comes from
  `POST /v1/records/delete-impact`, which counts what all the selected
  records cascade to once each. Records are then deleted one by one; one
  already gone counts as deleted, and any that fail stay selected and are
  named in the report. Selection belongs to the page and view: paging,
  filtering or sorting clears it.
- Writable cells (as in 5.4) show a pencil on hover or focus that opens the
  record page's inline editor in a layer next to the cell, with the same
  stale-write guard. Editing does not open the record, and the footer
  totals refresh after a save.
- A **New** button (`write` and a `user` actor) opens a form built from the
  object's fields: the label field first, then required fields, then the
  rest; inverse relations, read-only fields and `json` are left out. Empty
  optional fields are skipped, required ones are checked before sending and
  values pass the shared validation (9.3). It sends
  `POST /v1/objects/:object/records` with an `Idempotency-Key` that lives as
  long as the form, so a retry after a lost response cannot create a second
  record. Server errors land on their field: `422 invalid_values` per field,
  and a `409 unique_conflict` on the field it names, with
  a link to the record that holds a conflicting value. The new record opens
  in the side sheet.
- **Event type lists** use the same grid with event defaults. They sort by
  `occurredAt`, newest first, until another sort is chosen. After the title
  they show Occurred, the type's own fields (`medium` first, for
  conversations), Participants, About and Source (`channel`); the summary and
  External ID are available in the column menu but hidden. These built-in
  columns are read-only; Occurred, Source and External ID can be filtered
  and sorted with the operators the query engine takes on them, and they
  have no footer totals. A **Table / Calendar** switch shows a month
  calendar of when events happened (`?layout=calendar`) without a saved
  view. In place of the New button the top bar shows one muted line,
  "Logged by agents and integrations.", which opens a short help popover
  naming `log_event` and `POST /v1/events`. Merge is never offered; with two events selected the
  selection bar says "Events can't be merged".
- Clicking a row, or its label link, opens the record in a side sheet that
  slides in over the list (5.4 content). The open record is the `record`
  search parameter, so Back closes the sheet and a copied address reopens
  it; the row stays highlighted. The sheet is non-modal: clicking another
  row swaps the record without closing it. Escape or the close button
  closes it, and "Open full page" goes to `/app/r/:id`. Its memory tab and
  page are local to the sheet, since the list owns `cursor`.

### 5.3a Shell

- The sidebar starts with the workspace switcher and **Search** (⌘K).
  The main links are **Home**, **Chat**, **WhatsApp**, **Calendar**,
  **Dashboards**, **Pages** and **Automations**. Where the server has agents,
  **Agents** (5.17) takes the place of Automations. WhatsApp appears while an Admin
  has its page on. Chat and Dashboards appear when the workspace agent is
  available, and Pages when the server has a Pages address, except in Simple. Home carries the count of items waiting for review. In Simple it opens Needs you, Today and Recent activity. In Standard and above it opens the inbox when there are items, otherwise the activity feed.
- **Record** follows Automations for members who can write, once an admin
  turns Recording on ([recording spec](docs/specs/recording.md) §12). It
  opens a panel beside the sidebar, not a screen: record the microphone or
  **Upload audio**, naming the workspace that receives it, offering the
  calendar entry on now and saying when someone is already recording that
  meeting. Every second of audio waits in IndexedDB until it is sent, so a
  closed tab loses nothing: the panel lists it under **Not sent yet** with
  Finish and Discard. Saved recordings belong to the member, never to
  another person on the same browser. A recording another tab is still
  capturing is not offered (Web Locks), and a Discard the server has not
  confirmed keeps the recording on the device, sends nothing more of it and
  is tried again. Capture stops at the limits the server sets (§5.1); when
  the server takes no more, what it took is sealed and the member is told.
  Turning Recording off blocks new starts and keeps Stop for one under way.
  Below that, the member's recordings (an admin's lists everyone's, with
  **Show more**) in plain words (Recording, Uploading, Writing out the text,
  Done, Failed), with the actions the server offers for each. A dot on the
  button marks one recording now, or one of the member's being processed or
  failed.
- **Records** (entity types) and **Events** (event types) are separate groups,
  always open. Sections are set apart by space, not lines. Installed apps with
  sidebar links appear under **Apps**. Simple shows the entity and event lists in one flat list and hides Apps.
- **Agent briefing** (in Agent view) and **Settings** sit at the end. The
  account menu holds **Your account** in accounts mode, the **View** and
  **Theme** stepped controls, keyboard shortcuts, Documentation and Sign out.
  The three View levels are Simple (default), Standard and Agent. The selection is saved in this browser for the current workspace and actor. Cycle View with Command + period and Theme with Command + apostrophe. Use
  Control in place of Command outside macOS.
- The sidebar collapses to an icon rail with its toggle or ⌘\, remembered
  in `localStorage`. Records and Events open in anchored panels
  in the rail. Below `md`, the top bar opens the sidebar as a drawer.
- Every screen has a slim top bar with a breadcrumb and the screen's
  actions. The crumb before the title links to the page it names (a
  record's list, Settings, Home); a crumb with no page of its
  own stays plain text. Record lists fill the width; other screens use a
  readable centred column.

### 5.3b Saved views — `?view=`

A saved view (`ARCHITECTURE.md` 1.4) is a named filter, sort and column
set for one object, shown as a table, a board or a calendar. Source:
`GET /v1/objects/:object/views`.

- **Tabs.** The plain list, the built-in event calendar and saved views share
  one row. Tabs use the longest label, bounded to 168–240 px. Overflow scrolls
  and has an all-views menu. Narrow screens use the active tab to switch views
  and group tools under **…** with the active filter count. Drag tabs or use
  **Move earlier** and **Move later** to reorder them locally for this account.
  The active tab offers **Pin as default**, settings and, with write access,
  editing and deletion. **+** offers creation directly or with an available
  agent. New view copies the filter, sort and columns
  on screen, and asks for a name, a layout (Table, Board, Calendar), the
  field the layout needs, and who can see it. Only a view's creator can
  change who can see it.
- **State.** The open view is `?view=`. The last view used per object is
  remembered in `localStorage` (`retainer:view:v1:{workspace}:{object}`)
  and reopened from the sidebar unless a pinned default takes precedence. A failed read keeps the current view settings
  if available. People can retry an unavailable view or explicitly choose
  Show all. A successful read confirms when a view is missing. The server
  repairs a view when the schema changes under it. Anything a read still
  drops is listed in a notice (the view's `issues`). A board or calendar
  whose field went asks for a new one.
- **Unsaved changes.** The URL `filter` and `sort` run over the view's own;
  `{}` and `[]` mean "none" where the view has some, and a change back to
  the view's value clears the parameter. While they differ, the toolbar
  shows **Reset** and, with `write`, **Save view**, which writes them to
  the view. Without a view, a filter or sort offers **Save as view…**.
  Changes to saved columns, board options and calendar fields also wait for
  **Save view**. Moving a record still changes that record immediately.
- **Board.** One column per option of a single-select field, in option
  order, then "No {field}" if the field is optional. Each column pages on its own (25 at a time, "Show
  more"), shows its count, and can show a sum, average, min or max of a
  number or money field, from `POST /v1/objects/:object/aggregate` with
  `groupBy`. Options shows or hides columns and picks the total. Cards show
  the label and up to four non-empty fields in the view's column order
  (the Card fields menu).
- **Grouped tables and relation boards.** Grouped tables show collapsible sections
  with counts and optional totals. Sections fetch 25 records on entry to the
  viewport and page with **Show more**. Grouped tables can use a select, single
  relation or date. A relation board has columns for the linked records,
  with a separate column for unlinked records. Non-select groupings show
  up to 50 groups, then Other or Earlier for the remaining records.
- **View settings.** The tab tooltip shows the description. **Show view settings**
  reveals grouping, sort, columns, saved search
  and filters the regular chips cannot show. Removing a setting is an
  unsaved change until **Save view** is pressed.
- **Prepared views.** A view draft from chat or MCP previews real records or
  groups with the viewer's access. **Open** shows the filtered object page
  using `?build=<draftId>`. **Save view** makes a private view. **Edit with
  the agent** opens a chat with the saved ID, revision, settings and repair
  issues.
- **Calendar.** A month of whole weeks, starting on the viewer's first day
  of the week (`Intl.Locale` week info), with records on the day of a date
  or date-time field (a date-time on the viewer's local day). The month is
  `?month=yyyy-MM`. A day shows three records, or two and "N more", which
  opens the rest. The header counts records with no date. A month loads up
  to 1,000 records and says when there are more.
- **Moving.** With `write` and a writable field, a card can be dragged to
  another column, or a calendar record to another day, with a mouse, by
  touch (after a short press) or from the keyboard: Space picks it up, the
  arrows jump to the next column or day, Space drops it and Escape cancels.
  Each step is announced to screen readers. A move is a normal record
  `PATCH` with the stale-write guard; a date-time keeps its time of day. The
  card shows at its new place while it saves; a value held for review, a
  superseded value or a stale write puts it back and explains why. Cards
  have no manual order: a column follows the view's sort.
- Clicking a card or calendar record opens the side sheet as in the table.

### 5.3c Activity — `/app/`

The Activity view of Home. In Standard and above the sidebar opens it when nothing waits for review (5.2). Simple Home reaches it through Recent activity, and the **Home views** switch reaches it at any time
(`?home=activity`). `/app/activity` redirects here with its filters intact.
Old home links carrying an assertion or a review tab redirect to `/app/review`.

Source: `POST /v1/feed/query` (`Retainer.workspaceFeed` in the SDK). A read
projection combines visible shared events, new entity records and grouped
entity field writes; it never turns record changes into stored events.

- Newest **added** first, 30 at a time with **Load more**, grouped by local
  day. An imported event names its occurrence date separately. Filters use
  added time, so an old conversation imported today appears today.
- A readable column of cards: record identity, type/medium, title, time,
  conversation summary, participants/about links and secondary attribution.
  New-record cards show a small preview of the record's current details;
  update cards show asserted values, never invented before/after diffs.
- Field assertions from one transaction, record, actor and source form one
  card; initial record fields stay in the creation card. Two updates show
  initially, with the rest expandable. Superseded values say **Not the
  current value**. Pending proposals stay in Review. Original reviewed
  proposals are omitted because acceptance creates a new user assertion.
- **Revert update** on an Updated card asks for confirmation. A person with
  write access can retract the card's field assertions together when all its
  fields are editable. Retainer recalculates the affected fields from the
  remaining eligible assertions,
  and the reverted card drops out of the feed. Other recorded changes and
  the source conversation remain available.
- `field_assertions.write_at` preserves transaction grouping independently
  of assertion ranking timestamps. It is nullable for historical assertions:
  grouped update cards start with writes after this migration; existing
  records and conversations retain their original creation times.
- One control bar: a Show menu (Everything; Facts; Events, all or chosen
  types; Record changes, all or chosen types), the active filter chips,
  search, and Filter (Source, Date added, Linked record). URL state: `tab`
  (`events`, `records` or `facts`), `q` (Postgres full-text over the current
  record, and over a fact's text), `eventTypes`
  (entity or event type names), `channel`, inclusive local days `from`/`to`,
  and `linked`. Source filters match events or evidence cited by updates;
  records created without a source channel do not match a Source filter.
- A **Fact** card ("Company · Fact") shows a current, shared fact when it
  was remembered: its text, who wrote it, and each live event it cites with
  the quote. A fact with no sources shows only its author. Retracted,
  replaced and private facts, facts whose cited events were all deleted,
  and workspace memory never appear.
- Clicking the title opens its record in the side sheet (`?record=`).
- A background check offers **Show new updates** without moving the feed
  while someone reads. Private memory, hidden/deprecated types, deleted
  records, retracted assertions and superseded managed evidence are excluded.

V1 keeps event and record-write cards separate, linking updates to their
source conversation. Cross-request import batches, facts, comments and
personalization are deferred until there is a stable grouping contract.

### 5.4 Record — `/app/r/:id`

Source: `GET /v1/records/:id`, its provenance (9.1), facts and events.
An ID that was merged loads the surviving record and says so. The header's
breadcrumb (and the side sheet's) starts with a quiet class label before
the object's name: "Record · Company" or "Event · Conversation". On the
page, the label links to the object's list.

On an entity's page the timeline fills the main column with the fields beside
it; on narrow screens **Details** switches between the two. Under the name, the
header shows the values of the object's `summaryFields`, and the next meeting
when one is scheduled.

Three areas:

- **Fields.** Every field with its type's display. Each value carries its
  provenance (7): who wrote it, when it was observed, and the source
  event. A field with a pending assertion shows a marker that links to
  that row in the review inbox. Clicking a field's value (or its Edit
  button) edits it in place with the type's input, here and in the list's
  side sheet; Enter or Save writes and Escape cancels (inside the sheet,
  Escape cancels the edit before it closes the sheet). Saving sends
  `PATCH /v1/records/:id` with the record's
  `updatedAt` as `expectedUpdatedAt` (rule 2.5). A `412 stale_write` shows
  the new value instead of overwriting it, preserving the unsaved draft so
  the person can compare, discard it, or explicitly retry against the latest
  version. A history button opens every
  assertion for that field, including superseded, rejected and retracted
  ones, newest first.
- **Relations.** Many-to-one fields render as a link to the target. Each
  inverse (one-to-many) field renders as a short list of linked records with
  a link to the filtered object list.
- **Tabs** (`MemoryTabs`), the same on the record page, the event page and
  the side sheet. An entity has Timeline, Comments, Facts and Linked, and
  opens on Timeline. An event has Comments, What it added and History, and opens on
  Comments; it also shows Facts when `remember` has stored a fact on it. A
  calendar entry has Comments and History. An info button at the end of the
  row explains the current tab in a tooltip and stays in view while the row
  scrolls.
  - _Timeline_ (`?tab=events`, entities): everything that happened to the
    record in one list, newest first: communications, appointments, job
    results, record changes and team comments. It can be searched and filtered
    by type and, for communications and jobs, by source. Neighbouring record
    changes or comments within five minutes fold into one row unless a filter
    is on. `?tab=calendar` opens the record's meetings, upcoming before past,
    and `?tab=history` its record changes alone.
  - _Comments_: `GET /v1/records/:id/comments`. Oldest first, as a
    conversation reads, with "Load earlier comments" above and the box below.
    Author, time, "edited", text with its line breaks. Enter adds a line and
    ⌘/Ctrl+Enter posts. A draft is kept per person and record for the visit,
    in memory only, with an idempotency key that changes only with the text,
    so a retry after a lost response posts once and keeps the draft until it
    has. The author edits in place; the author or an admin deletes, after
    confirming. Agents and read-only keys read and see no box. Comments are
    in no other list.
  - _Facts_: `GET /v1/records/:id/facts`. Content, `validFrom`, writer, and
    each source with its quote; a fact with no sources says "No source
    event". Retract (`DELETE /v1/facts/:id`) asks for confirmation.
  - _History_: `GET /v1/records/:id/timeline?types=field_change`, grouped by
    day, newest first. Each value asserted for
    a field reads "<Field> set to <value>" with who set it and the cited
    event, and one that is not the current value says so, never as a change
    from an earlier value. Filtered by field, kept in the URL (`fields`); a stale
    cursor offers to start again. An address with the old `?tab=timeline`
    opens History.
  - _Linked_ (`?tab=linked`): `GET /v1/records/:id/linked`, grouped by
    object, with the total shown for each group. Each row links to the
    record and shows its select values and the label of the relation field that
    connects it, with the record that owns the field. Agent view also
    shows the field API name. Load more
    appends the next page to the same groups.
  - _Agent context_ (`?tab=context`, entity records, Agent view only):
    `GET /v1/records/:id/context`, the pack `get_context` returns, in the
    order the agent receives it (5.8).
  - _What it added_ (events): `GET /v1/events/:id/claims?own=false`. Values on
    records and facts that cite the event, not the values it logged itself.

  One list style across every tab: `Entry` rows in `EntryList`, an icon, a
  title, the time at the far end, then the text and who or where it came
  from, divided by a line. Long text wraps inside the row; facts and summaries
  clamp with "Show more". Every list adds its next page in place with "Load
  more". An empty tab is one line (section 8), and a first load
  shows placeholder rows. The tab row sticks under the header while the tab
  scrolls; the panel always fills the screen under it, so switching tabs never
  moves the row, and a tab opened while the row is stuck starts at its top.

### 5.4a Record actions

A menu in the sheet's header and the record page's top bar, for `write` keys
with a `user` actor. Each action confirms in a dialog first. When the
record is gone, the screen leaves it (the sheet closes; the page goes to the
object list) and the shell shows what happened above the next screen until
dismissed.

- **Merge a duplicate…** searches the same object for the other record,
  then opens the merge dialog with the current record as the survivor. The
  dialog (shared with suggested merges) asks which record keeps its ID, the
  older one by default, and lists only the fields where the two differ. A
  field only one record has keeps that value. Where both have one, the
  person picks the kept record's, the merged record's, or the server's rule
  ("Newest wins", or "Combine both" for emails, phones and links); only
  explicit picks are sent as `values`. `POST /v1/records/:id/merge` carries
  an `Idempotency-Key` per dialog. A merge cannot be undone, so its button
  is `destructive`.
- **Delete…** soft-deletes the record (`DELETE /v1/records/:id`). The
  dialog names the records a delete would take with it, counted by object
  (`GET /v1/records/:id/delete-impact`, which follows cascading relations
  at any depth with the same traversal as the delete), and enables its
  button once that count is in. The report counts what the server deleted.

### 5.5 Search — `⌘K`

`POST /v1/search` as the person types (after a 200 ms pause): records grouped
by object, then events, then facts, each list ranked by the server. A
record hit found only by the fuzzy label fallback is marked "similar name".
A fact opens its record on the Facts tab. Below the results, objects whose
name matches jump to their list.

### 5.6 Event — `/app/e/:id`

Source: `GET /v1/events/:id`. Type, medium (when the type has a `medium`
select and it is set) and source beside it, time, title, summary, the
type's other fields, participants (matched and unmatched with the reason),
the records it is about (by label, each a link), and everything that cites
it: field assertions and facts (9.1). The UI calls `channel` **Source**
everywhere.
Participants and `about` records can be added and removed (a person only).
Delete (`DELETE /v1/events/:id`) shows the server's counts afterwards:
values removed, records updated and facts hidden. An event opened
as a record (`/app/r/:id`) shows the same details and links here.

A recorded meeting (`recording` in the details) shows a player with the
length saved with the recording, the transcript (each line plays from its
moment), and its speakers, whom a member can name; a file the browser cannot
play is offered as a download, and erased audio or a partial recording is
said plainly ([recording spec](docs/specs/recording.md) §12).

Events are logged by agents and integrations, so event types have no "New"
button. People write comments on them instead (5.4). An event's **About**
picker, and the Activity feed's **Linked record**, offer entities only; links
to events from before that rule still show and can be removed.

### 5.7 Schema — `/app/schema`

A tab of Settings. Read-only in v1. Agents change the schema; people approve (5.2). Three tabs
(`?tab=`), with a "N proposed" link to the review inbox in the top bar when
changes are waiting:

- **Objects.** It opens with one short paragraph per class: what a record
  is and what an event is. Then a list of objects (standard first, with icon and field count)
  beside the selected one (`?object=`): its owner, label field,
  description and a link to its records. Its fields are a table that can be
  filtered: label, type with an icon and what the settings add
  ("Single select · 4 options", "Relation · One Company"), checks for
  Required, Unique, Filterable and Searchable. A field shows its owner
  (`system`, `workspace`, `agent`) only when that differs from its object's,
  and icons mark protected and read-only fields; the side sheet always names
  the owner. Clicking a field opens it in a side sheet
  (`?field=`): definition, select options, the relation's target,
  cardinality, other side (linked) and delete behaviour, and each flag in
  words. Entities are listed under **Records** and event types apart under
  **Events**, with an "Event" badge and their built-in columns
  (`occurredAt`, `channel` shown as Source, `externalId`); their protected
  title and summary fields are marked. Under the objects, a "Built-in" list holds facts
  (`builtIns` from `GET /v1/schema`): each shows its description, its fields
  with a line on each, with nothing to edit. Agent view adds API names,
  stored values and the tools (5.8).
- **Diagram.** The objects as cards on a React Flow canvas (`@xyflow/react`)
  that pans, zooms and lets cards be dragged. Each card lists the field that
  names its records and its relation fields, with what each links to ("One
  Company", "Many People"). Each relation is one line from the many side's
  row to the one side's row (an unmatched one-to-many field still gets one),
  ending in a crow's foot on the many side and a bar on the one side.
  dagre (`@dagrejs/dagre`, MIT) lays the cards out in columns, with what is
  linked to on the left; a line that skips a column runs above or below the
  cards in it, and lines between two columns get their own lanes. Dragging a
  card switches the lines to stepped paths until Reset layout. Clicking a
  card, row, or line highlights its relationships and opens their details
  in a panel beside the canvas (below it on narrow screens). The panel can
  focus on direct neighbors or open the corresponding definition in the
  Objects tab. Find object centers on matches for display or API names.
  Field labels appear as you zoom in. Full screen keeps the same canvas
  and restores the page viewport on exit. React Flow and dagre load when
  the Diagram tab is first opened. Event types have an About row with a
  dashed line to an Any entity card. Show event types toggles these cards
  and their connections.
- **Change history.** `GET /v1/schema/changes` as a timeline, filterable by
  status (`?status=`): each change's summary and its steps, grouped as on
  the review card (a failed change, which has no diff, lists its request
  in words), reason, proposer, who decided, and the schema version it
  produced.

A workspace with no template applied shows the template list
(`GET /v1/templates`) and an Apply button for `schema:write` keys.

### 5.8 Agent view

The account menu's **View** control has three levels, **Simple**, **Standard**
and **Agent** ([Simple view](docs/specs/simple-view.md),
[Agent view](docs/specs/agent-view.md)). Simple is the first-visit default.
The browser stores the chosen level under a scoped `retainer:view-level:v2`
key for each workspace, actor and staff distinction. It holds `simple`,
`off` or `agent`; any other value starts in Simple. The old browser-wide key
is ignored. With storage refused, the choice lasts for the visit. In the menu
the levels are radio stops on a stepped slider, stacked on narrow screens. At
Agent each page header has a badge that returns to Standard. ⌘. cycles
through the three levels and ⌘K offers the other two. Permissions and
available agent tools stay the same. `useSimple()` is true at Simple only and
`useAgentView()` at Agent only.

Anything only an agent or its builder needs belongs in Agent view: API names,
IDs, stored values, tools, routes, code and raw JSON. Standard uses labels and
plain words. At Agent, how agents address, read and write what is on the page:

- Object and field labels show their API names beside them: list column
  headers and the list's title, the filter and sort menus, the record's
  fields and relations, the event's details, and the create form.
- Record and event pages, and the side sheet, show a **For agents** section:
  the object's API name and class (`entity` or `event`), the record ID with a
  copy button, and the tools and routes that read it (`get_context`,
  `get_record` and `get_timeline`; for an event, `get_record` and
  `get_event_content`) and write it (`upsert_record`; nothing for an entry a
  connected calendar manages). An event says how it was logged (`log_event`)
  and how it is corrected: `upsert_record`, or `correct_synced_event` when it
  is synced.
- Lists, dashboards, pages, agents and automations show the same in one line
  (`AgentLine`): the ID, except on a list, and the tools that read and write
  them.
- Event rows show their raw identity: on a record's timeline, `via` and
  `externalId`; in the activity feed, the type's API name, `channel` and
  `externalId`. The Comments tab names its tool and route, and each comment
  its ID and author actor.
- The Schema page shows API names, select options' stored values, universal
  IDs, field descriptions, how agents read and write each object, and
  **Schema details** (version, template and workspace bindings). An event
  list names the tool and route that log events. A replaced or removed value
  or fact shows its API status, `superseded` or `retracted`. Below Agent the
  same places use labels and plain words.
- An extension run's **Technical details** (times, result code, run ID), an
  automation version's **Plan code**, and the raw output of each action in an
  agent preview.
- A **JSON** tab on record and event pages shows the REST response as
  returned (`?tab=json`; below Agent the address falls back to the first tab).

And what Retainer tells agents:

- Field descriptions under the field's label on records, events, the create
  form and the Schema page; in the API name's tooltip in list column headers
  and the filter and sort menus; the object's description under its list
  title.
- An **Agent context** tab after JSON on entity records and their side
  sheet (`?tab=context`): the `get_context` pack with its size, what was
  left out, a 2,000 / 8,000 / 16,000 budget picker and a raw JSON toggle.
- **What agents are told** (`/app/briefing`) opens from **Agent briefing**
  above Settings in the sidebar. The address works at any View level.
  The page shows connection instructions, workspace and personal memory as read
  at the start, schema descriptions, objects and fields with no description,
  tools, and guides. Read only.

### 5.9 Extensions — `/app/extensions`

Every screen is a page; only the uninstall confirmation is a dialog.

- **List** (`/extensions`): **Installed** cards (name, a status badge, and
  badges for an update that is held or just applied and for destinations that
  wait) open the
  extension's page. **Available** cards hold the extensions not installed,
  each with **Set up** for admins. An Available card for an extension that
  imports from a source says that what it imports is visible to everyone in
  the workspace.
- **Extension** (`/extensions/:id`): the status and version, destinations that
  wait for a decision, notices for a missing runtime or the last error, and an
  actions menu (Reconnect, Enable, Disable, Uninstall). Upgrades apply on their
  own. One that can't (it adds AI access, needs an input, or conflicts with the
  schema) says why, with **Upgrade to …** where an admin can resolve it. Tabs
  (`?tab=`): Overview (access, sync progress, where it runs), Connections
  (for extensions each person connects, which open on this tab; a person's
  connect form is inline), Destinations, Settings (saved without a review;
  credentials and account settings go through Reconnect), Runs, and App
  credentials for standalone apps.
- **Setup** (`/extensions/new/:registration`) is one page: what the extension
  does, a line that it can access the whole workspace, its settings and
  secrets, its destinations, a notice when it uses AI, and one button. The
  installed extension's page opens next. `/upgrade`, `/reconnect` and
  `/bindings` under `/extensions/:id` use the same page for one change
  ([simpler access spec](docs/specs/extensions-simple-access.md)).

**Waiting destinations.** A new field on an object the extension doesn't own
waits for an admin. The card says what it wants to add and where, and the admin
approves it, maps it to an existing field or dismisses it. The extension runs
without it meanwhile. Suggestions from `configure` fill the choice in.

**Destinations** (`routes/extensions/bindings.tsx`, `ui/mapping.tsx`) say
where an extension saves data, in plain words: one card per kind of record it
imports, an arrow to the list it goes to (an existing list, a new list, or
Don't import), and, folded under a one-line summary, its fields and any values
they map, such as each status. A suggestion shows its reason only while the
choice still matches it. The Destinations tab shows the same cards as text,
with labels rather than API names.

### 5.10 Chat — `/app/chat`

A person's chats with the workspace agent ([agent spec](docs/specs/agent.md)
§6). Shown only when the server runs the agent: `GET /v1/me` says
`agentAvailable`, and the sidebar link and routes are absent otherwise
("Chat is unavailable"). Code: `routes/agent/`.

- **List** (`/app/chat`): a line on what the agent does, a message box that
  starts a new chat with its first message, and the person's chats, newest
  first, with "Answering…" on one whose turn is still running. Chats are
  private to their person.
- **Chat** (`/app/chat/:id`): the saved messages (`GET /v1/agent/chats/:id`),
  then each new turn streamed with AI SDK `useChat`. The server's copy is the
  chat: it carries every turn's ending (spec §6.1), so once a turn ends, after
  Stop and on a reload the page shows it in place of what it streamed. A copy
  fetched mid-turn (a window refocus) never replaces the stream. Every turn takes a fresh
  stream token (`POST …/token`) and posts exactly one text part to its
  `streamUrl` with that token and no cookie (spec §6.1); the runtime refuses
  anything else.
- **Messages.** The person's on the right. The agent's show, in order, its
  reasoning folded under "Thought about it", each tool call as one plain line
  ("Searched for “Acme”", "Saved a record"; a failure says why) that opens to
  the call's input and result, the answer as Markdown, and web sources. A
  turn that didn't complete says how in plain words; a chat too long to go on
  offers a new one instead of the message box.
- **Suggested replies** appear under the latest completed answer while the
  message box is empty. Choosing one sends it as the person's message.
  Suggestions stay through the chat's automatic refresh, and reset when the
  person sends another message, leaves the chat, or reloads the page.
- **The mark.** The agent's last message carries the mark, and its mood
  follows the stream (avatar spec §7): listening while the person types,
  thinking before it acts, reading for read tools and web search, saving for
  writes, working while the answer streams, done when the turn ends, error
  when it fails. A status line beside the message box says the same in words.
- **Stop** cancels the turn on the server (`POST …/cancel`) and stops reading
  the stream; the saved chat then says "Stopped.", and the page checks back
  while the runtime is still stopping, so a step it saved late shows. A message
  refused before the agent answered (another turn stopping, today's limit)
  stays on screen with the refusal. **Delete** asks first, then erases the chat; what the agent
  saved to the workspace stays.
- **A turn still running** from an earlier visit (a reload, another tab) shows
  what was saved so far and "Still working on your last message…", checks back
  until it ends, and can be stopped. Joining its live stream is later (spec
  §6.5).
- Refusals are in plain words: another turn running or stopping, today's
  limit, the agent unavailable.

### 5.11 Dashboards — `/app/dashboards`

Dashboard drafts render through the dashboard's live queries under the
viewer's session. **Save dashboard** keeps a private dashboard. An edit names the
saved dashboard and revision and offers **Update** or **Save as new**.
Charts also offer their data in a table.

`/app/dashboards` opens a dashboard, never a list. Every dashboard the person
can see is a tab, in the same strip as a list's views (`routes/tab-strip.tsx`).
It opens the one chosen with **Open this one first**, else the last one open,
else the first tab. That choice, the last one open and the tab order are kept
in the browser. A lock marks a dashboard only its maker sees.

The open tab is its menu: who made it, **Open this one first**, move, the
source chat when available, sharing, rename and delete. Simple view has no
sharing, rename or delete. A dashboard that can't be loaded says so under the
tabs, so the others stay in reach. With no dashboards, the page asks what to
keep an eye on and offers up to four from the workspace's own objects. Picking
one starts the chat that builds it. After a deletion, a report offers **Undo**,
as it does for a saved view (`ARCHITECTURE.md` 1.4). **Edit with the agent** opens a new chat
with the saved ID, revision, program and any issues.

### 5.12 Reviewing prepared builds

The same preview card renders successful build tool results in web chat
and at `/app/builds/<workspaceId>/<draftId>` for MCP links. The link opens
the named workspace after sign-in. The preview reads the draft by ID and
the Keep button sends only the action. Chat history keeps older previews
available on demand. Chats pinned before prepared builds still render
their original dashboard and view fences.
See [Building with agents](docs/specs/feature-builds.md).

### 5.13 Calendar — `/app/calendar`

Schema's Calendar panel can configure whose time an object blocks. Calendar
record cards show the assigned members or why the record blocks nobody. Agenda
calculates free gaps from `availability[].busy` for the selected schedules,
including hidden calendar and object layers. Records from blocking objects
follow the selected people via `assignedMembers`, including records with
no current member. The signed-in person is selected even without a connected
calendar. Objects without a blocks setting and key mode show all records.

Calendar in the sidebar opens the current week in the browser's time zone.
On narrow screens it opens Agenda, a chronological list of that week.
Day, Week, Month, and Agenda share a selected date. Members can add teammates'
calendars and display times in any time zone used by the selected calendars.
The Calendars control groups teammate membership, calendar and object layer
visibility, and display time zone in a panel. A non-default time zone stays
visible in the toolbar. A single warning banner shows sync problems or
incomplete availability, except missing coverage for the signed-in person
with no connected calendar, which the connection prompt explains. All unknown
coverage prevents free gaps. Calendar and object layer labels are keyboard-
and touch-accessible visibility toggles.
They default to on and are remembered per person, workspace and browser.
Private time appears as Busy. Opening a shared meeting uses the record sheet with participant responses, meeting links, comments and
history.

Day and Week open near the start of the workday. Clicking a time slot or using
Ask agent to schedule fills in a time range. Continuing to Chat opens an
editable draft. The person decides when to send it.

A record lists its own meetings from its timeline (5.4).

How meetings are drawn is in the
[calendar display spec](docs/specs/calendar-display.md).

### 5.14 Automations — `/app/automations`

One list of everything that works on its own: [Jobs](docs/specs/jobs.md) and
[voice agents](docs/specs/voice-agents.md). Source: `GET /v1/automations`.
Code: `routes/automations/`, `routes/jobs/`, `routes/voice-agents/`.

- **List.** **Needs you** comes first: one group per automation, one
  line per decision, and one action per line (Review changes, Retry, Retry
  all N, Check message, Answer, See what failed). Jobs that need the same
  thing share a line ("Omar Haddad and 11 others have errors"). The first four
  groups show; the rest wait behind **Show N more**. Below it, search and a **Status** menu (Active,
  Completed, Paused, Archived, Off), both in the URL, and a table: the
  automation with how it starts, how many are in progress, when it last ran
  and when it runs next. Each names its channels, and one that answers calls
  lists the other automations that start after a call under it. Unfinished setups
  offer **Continue setup**. The screen follows the browser's language in
  Hebrew, right to left.
- **New automation** starts a chat (5.10). The agent builds it and turns it on.
  The chat then shows a strip, **On**, with **Undo**, **Pause** and a link, or says
  that it is turning on, what it waits for or what stopped it
  (`routes/automations/setup.tsx`). The email's link opens the same strip.
- **Changed by your agents** sits above Activity on Home: the last seven days,
  three at first, each with **Undo** where there is one
  (`routes/automations/agent-changes.tsx`).
- **One way to decide.** What an agent without trust prepares, and another member's
  account, still ask. Every decision is a short question, one plain
  sentence, a few rows and one primary button, with Decline beside it
  (`routes/jobs/decision.tsx`, `draft-decision.tsx`). Afterwards a strip says
  what happened, with **Undo** where there is one and a link onward. The chat
  card, the decision page (`/app/automations/decide/:id`) and Details
  (`/app/jobs/drafts/:id`) share it. An editor or admin turns an automation on
  or applies a change. A member whose own account it uses allows that access
  first ([publishing spec](docs/specs/automation-publishing.md)). **Open automation**
  in a chat opens it with the chat beside it.
- **One automation** (`/app/automations/:id`, `one-page.tsx`): an agent and
  the plan it owns are one automation, so either ID opens the same page, and
  the old `/app/jobs/plans/:id` and `/app/voice-agents/:id` addresses lead to
  it. Source: `GET /v1/automations/:id`. The header has one **Pause** (or
  **Resume**), which asks first and says what stops, one **Edit with agent**
  and a ⋯ menu. A strip names what waits on a person. **How it runs** says how
  it starts, every way it reaches people (email, WhatsApp and phone, side by
  side) and how it ends; each part opens its section of Setup. Then three
  tabs, in the URL (`tab`, `section`):
  - The records it follows, named by their object ("Patients"): in progress
    or ended, each with where it stands and the last contact. An automation
    that follows nobody opens on Conversations instead.
  - **Conversations**: emails, messages and calls in one list, by day, with a
    filter for each channel. Source: `GET /v1/automations/:id/conversations`.
  - **Setup**: goal and instructions, starts and ends, what it may do, limits,
    one section for each channel, and **Changes**, the one history. A channel
    can be turned off alone. Phone has the most in it: the numbers and web
    link, how it sounds, and other automations that start after a call.

  Every sentence is built from the plan's data (`routes/jobs/plain.ts`), never
  from the server's access list. `?version=` opens one version: each changed
  row says **Changed** and what it was, and a proposed version has its decision
  on top. `?bulkReview=` asks to start for several records.
- **One record in it** (`/app/jobs/:id`): any question for a person first,
  then **Now** and **Next step**, a box to tell it something about that record,
  and **What happened**, newest first. Each run is a sentence and its results,
  with the tool steps behind **Show every step**. A note can be taken back until
  a run reads it. Stop and the record are in the ⋯ menu.
- **"Job" and "plan" stay in the code and the API.** On screen it is an
  automation, and the person or record it follows.
- **Review of a draft** (`routes/voice-agents/`): an editor can try a call as an
  unknown or a matching visible customer, or type a message; the typed preview
  shows its actions and marks simulated results. An operator assigns numbers.

**What the agent did** shows one conversation as a timeline: what the agent
knew at the start, what was said, each hand-off to its backend model, each
action with its input and result, and waits of three seconds or more before a
reply. A hand-off that ran no action stands out. It is closed until opened, and
sits on the conversation's event (5.6). The
Conversations tab shows it for every call and chat, as **What it did**.

### 5.15 Pages — `/app/pages`

These screens are for looking and deciding. Agents make and change pages, so
there are no fields for HTML, mappings or inputs, and **New page** only gives
words to paste into the person's own agent.

- **A page** opens as a visitor sees it, filled with a record the server picks.
  The name at the top switches the record. It asks again every few seconds, so
  an agent's saved draft shows by itself.
- **Publish changes** shows when the draft is newer than what is live. **Share**
  copies the link for the record on screen, and publishes a page that never was.
  Neither asks for confirmation, because both can be taken back.
- The menu has **Links**, **Versions**, **Copy for my agent**, **Unpublish** and
  **Delete**. **Answers** shows once there are any, and says whose link was
  used, never that they answered.
- **A record** lists the pages made for its type, each with its own link.
- The preview comes from the Pages address. Messages from it count only when
  they come from that frame, and their text is shown as text.
- Without a Pages address the sidebar has no entry. ⌘K still opens the screen,
  which says what the operator must set and keeps drafts and answers readable.

Screens are in `routes/pages/`. See [Pages, agent first](docs/specs/pages-agent-first.md).

### 5.16 WhatsApp — `/app/whatsapp`

The chats on the workspace's WhatsApp numbers, to read. `/app/whatsapp/:chat`
opens one beside the list. On a phone, the list and the chat are separate
screens. The search and the filters are in the address.

- The list is polled every 10 seconds and the open chat every 5, while the tab
  is visible. Each refresh reads every part that was scrolled to, so longer
  lists refresh less often.
- **No row moves under the pointer.** While someone points at the list, moves
  through it by keyboard or has scrolled it, rows update where they are. New
  chats, and chats that would move up, wait behind an "N new" button.
- The chat opens at its newest message and follows new ones from there. Older
  messages load above without moving what is being read.
- Each message reads in its own direction. The person is on the start side and
  the workspace on the end side.
- An Admin's switch is in **Settings → Connections → Phone numbers**. The
  sidebar follows it at once, and other open tabs on their next load.

Screens are in `routes/whatsapp/`, their looks in `ui/chats.tsx`. See the
[spec](docs/specs/whatsapp-page-v0.md).

### 5.17 Agents — `/app/agents`

What the workspace's agents do, and the places a person steps in. The page
edits no definition: a person changes an agent by asking for it. The routes
say "Agents are unavailable" where the session has no `agentsAvailable`.

- **The list** has every agent that is not archived, how much it works on and
  what needs someone, with one link to Automations. **New agent** opens a chat
  with the Assistant, as the other New buttons do. Where there is no Assistant
  it says to ask your own agent.
- **An agent** (`/app/agents/:id`) has **Assignments**, **Conversations** and
  **Setup**. The tab, the filter and what is open are in the address.
  **Change with chat** opens one chat for as long as the page is open.
  Under the name are its state and description. Assignments starts with a map
  (`ui/run-map.tsx`): what starts it, how it reaches people and when it ends.
  Each part opens its section of Setup.
- **Setup** shows one section at a time (`ui/section-list.tsx`): instructions,
  starts and ends, what it can do, limits, each channel and earlier versions.
  The section is in the address. On a phone the list comes first.
- **An open assignment** starts with what it needs: a question, or an action
  whose result is unknown. Then a message, **Stop**, what was said, and what
  happened. Its bookkeeping (notes, wake-ups, looking things up) shows only in
  Agent view.
- **A test** opens at its own link and is in no list. It shows what it held
  back and how it would have ended.
- Times are in the workspace's time zone. Lists are read again every 15
  seconds, and open work and a version being checked every 5.
- An agent's questions join those of automations on Home, with Jobs off too.
  They are their own read (`GET /v1/assignments?attention=mine`), counted into
  the badge. An answer has no undo.
- A record lists the assignments about it, live ones first.

Screens are in `routes/agents/`; `routes/agent/` is the Assistant. See the
[build contract](docs/specs/agents-rebuild-step-4.md) §7.

### Not in v1

Creating or editing objects and fields in the UI, manual card order on boards,
and bulk record actions other than delete and merge (chat can prepare a bulk job
start). Workspace,
member and key management is in the web app in accounts mode (ARCHITECTURE 7.3);
in key mode it stays with the operator CLI (7.1).

---

## 6. Field types

### 6.1 One module per type

`src/fields/<type>/` exports:

| Export    | Does                                                                                  |
| --------- | ------------------------------------------------------------------------------------- |
| `Display` | Read-only rendering for a table cell (`compact`) and the record page (`full`)         |
| `Input`   | Editing control; produces a value that passes the type's schema in `@retainer/shared` |
| `Filter`  | The operators offered in the list filter bar for `isFilterable` fields                |
| `isEmpty` | Whether a value counts as empty for display                                           |
| `label`   | The type's name where the schema is shown, e.g. "Single select"                       |
| `icon`    | The type's icon on the schema page                                                    |

A registry maps every `FieldType` in `@retainer/shared` to its module, and a
unit test fails when a type has no module. Before implementing inputs,
extract the server's pure field-aware validation and normalization into
`@retainer/shared` (9.3). Both server and UI use it; the existing composite
Zod shapes alone are not equivalent to server validation. Local validation
covers value shape and field settings. The server remains authoritative for
uniqueness, relation targets, scopes, concurrency and other database checks.

### 6.2 Behaviour per type

The last column is where to read how Twenty behaves (2). Paths are under
`packages/twenty-front/src/modules/`.

| Type           | Display                                                  | Input                                                                 | Twenty reference                              |
| -------------- | -------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------- |
| `text`         | Single line, full text on hover                          | Text field                                                            | `ui/field/display/components/TextDisplay`     |
| `number`       | Locale formatting                                        | Numeric field                                                         | `NumberFieldInput`                            |
| `boolean`      | Check or dash                                            | Yes / No list in place; a switch in forms                             | `BooleanDisplay`                              |
| `date`         | Date in the viewer's locale                              | Date picker                                                           | `DateDisplay`                                 |
| `date_time`    | Date and time in the viewer's time zone, ISO on hover    | Date and time picker                                                  | `DateTimeDisplay`                             |
| `select`       | Option label as a badge                                  | Searchable list of `settings.options`; saves on the pick              | `SelectDisplay`, `SelectFieldInput`           |
| `multi_select` | Badges, overflow as "+n"                                 | Searchable list, a check per option; saves when the list is left      | `MultiSelectDisplay`, `MultiSelectFieldInput` |
| `money`        | Amount from `amountMicros` with `currency`               | Amount plus searchable currency picker; micros without floats         | `CurrencyDisplay`, `CurrencyFieldInput`       |
| `emails`       | Primary, "+n" for additional                             | List editor: add, remove, set primary; at most `settings.maxValues`   | `EmailsDisplay`, `EmailsFieldInput`           |
| `phones`       | Primary with country, "+n"                               | List editor with country code                                         | `PhonesDisplay`, `PhonesFieldInput`           |
| `links`        | Primary label or host, "+n"                              | List editor of URL and label                                          | `LinksDisplay`, `LinksFieldInput`             |
| `full_name`    | "First Last"                                             | Two fields                                                            | `FullNameFieldInput`                          |
| `address`      | One line: city, country; full address on the record page | Grouped fields; `lat`/`lng` shown, not edited                         | `AddressFieldInput`                           |
| `relation`     | Target record's label as a link                          | Record list searching the target object; inverse fields are read-only | `RelationManyToOneFieldInput`                 |
| `json`         | Collapsed preview, formatted on the record page          | Read-only in v1                                                       | `JsonDisplay`                                 |

In a table cell, a list (`multi_select`, `emails`, `phones`, `links`, a set
of `relation`s, an event's participants) stays on one line: `FitList` shows
as many items as the column's width holds, then "+n" for the rest, and
widening the column shows more and lowers the count. Single values truncate
with an ellipsis.

Composite values are replaced whole (rule 2.2), so list editors send the
complete value, not a diff.

Editing in place (a grid cell or a record's field) opens the list itself
for `select`, `multi_select`, `relation` and `boolean` (`FieldPicker`), and
a small form for the rest. A click outside saves a changed draft, Escape
drops it, and an unchanged value is never written, so it adds nothing to
the field's history. A multi select keeps its picks until the list is left:
a click outside, Enter with no option highlighted, or ⌘/Ctrl+Enter.

### 6.3 Schema cache

`GET /v1/schema` returns `workspace.schemaVersion`. The schema is cached in
TanStack Query under `[workspaceId, 'schema']`, with a copy under
`[workspaceId, 'schema', schemaVersion]`, and re-read on window focus and
after any schema approval. A `404` on any API read triggers one schema
refetch and one retry of the request before showing an error.

### 6.4 Mutation and session cache rules

All workspace queries include `workspaceId` in their keys. On logout, an
expired or revoked session, or replacement of the signed-in identity, cancel
in-flight queries and clear cached data before rendering another session.
Responses from the previous session must not repopulate the new cache.
Column preferences use workspace and object identifiers in their storage keys.

After a mutation completes, invalidate the affected queries:

| Mutation                                                   | Refresh                                                                                                         |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Record edit                                                | Record, object lists, field provenance/history, review pages and totals                                         |
| Assertion accept or reject, including partial bulk results | Review pages/totals and affected records, lists, provenance/history and event claims                            |
| Schema approval or template application                    | Schema, schema changes, review totals, and record/list queries built from the old schema                        |
| Fact retraction                                            | Record facts and the cited events' claims                                                                       |
| Event deletion                                             | Event and claims, affected records and their lists, provenance/history, facts, event lists, review pages/totals |

If the response does not identify all affected queries, invalidate the broader
workspace query group. On `412`, refetch the record before offering an explicit
retry. Refetch active data on window focus to pick up agent and reviewer writes
from other clients; mutation responses are not a substitute for fresh reads.

A failed refetch (on focus, polling or after a mutation) keeps what is shown.
A screen puts `QueryError` in place of its content only when it has nothing
loaded (`failedToLoad` in `routes/state.tsx`). A section that keeps showing
its data may show the error beside it.

---

## 7. Provenance

Provenance is what sets this app apart, so every value shows it the same
way.

- **Actor badge.** The four actor types (`user`, `integration`, `agent`,
  `system`) each get a fixed icon and label, with the actor's `name` (or
  `id`) next to it.
- **Sourced value.** A value written by anyone other than the viewer has a
  dotted underline. Hovering or focusing it shows: who wrote it, when it was
  observed and the source event's title and date (field assertions
  carry no quote). This follows Comp AI's `SourcedValue` and `Provenance`
  components, which may be copied (2).
- **Pending marker.** A field with a pending assertion shows a small badge
  with the proposed value on hover and a link to review it.
- **History.** Opened per field (5.4): every assertion with status, actor,
  `observedAt`, source and, for reviewed ones, who decided.

---

## 8. Design rules

Taken from Comp AI CRM's `docs/design.md`, which works well for a tool like
this:

- `src/ui` is the only source of UI. Screens compose its components and do
  not pass styling `className`s; a new look is a new variant in `src/ui`.
- Only two things are filled: `primary` for the action you want and
  `destructive` for the one you cannot undo. Everything else is outline or
  ghost.
- One brand colour, the same value in light and dark. Neutral greys.
- Radius from the scale only: `rounded-sm` for small controls, `rounded-md`
  for buttons and inputs, `rounded-lg` for popovers, dialogs and table
  shells.
- The theme defaults to System. Choosing Light or Dark pins the appearance in this browser.
- Keyboard first on the Standard review inbox: `j`/`k` to move, `a` to accept,
  `r` to reject, `x` to select.
- No raw `<select>`; lint rejects it. A choice is a `SelectMenu` (a button
  opening a searchable `OptionList`), or a `NativeSelect` for a few options
  in a short form or grouped options on touch screens. A list of actions or
  of one-of-many settings is a `Menu`. Lists move with the arrow keys and
  pick with Enter.
- Checkboxes, radios and switches are `Checkbox`, `Radio` and `Switch` from
  `src/ui/choice.tsx`, never an `<input type="checkbox">` or `"radio"` in a
  screen. They draw the control (`ui-checkbox`, `ui-radio`, `ui-switch` in
  `style.css`, never the browser's), take a `label` and an optional
  `description`, and centre the control on the label's first line at any
  text size. A test fails if a screen draws its own.
- Guidance goes behind the info button: pass `hint` to `Page`, `Panel`,
  `Dialog`, `FormField`, `SettingsSection` or `Section`, or wrap any other
  heading in `WithHint`. A field's `note` is for a visible word or two, such
  as "Optional". Don't add a muted line under a heading
  (`DESIGN.md`, Steps and disclosure). Use `Dialog`'s `hint` only when the
  dialog focuses a field on opening; otherwise the info button takes the
  focus and its text opens by itself.
- Say a name once. `Page` puts a top-level page's heading in the top bar and
  nowhere else; under a parent, the top bar holds the way back and the page
  shows the heading. A section whose only button already names it has no title.
- An empty list is one line: `Empty` with "No pages yet", or "No matching
  pages" when a search or filter hides them. It carries the button that starts
  the thing only when the top bar doesn't. A failed load is a `QueryError`,
  never an empty list.
- Separate groups with space and a thin line, as `SettingsSection` does. Don't
  put a bordered box inside another. A `Notice` has a frame only for a warning
  or an error; loading, saved and explanatory lines are plain text.
- A `Badge` marks an exception, or a state to act on or tell apart. The normal
  case, such as Active or Done, is `<Badge tone="quiet">`: plain text.

---

## 9. Server and SDK routes the app relies on

### 9.1 Routes added for the app (AGPL server)

The first releases added these. [ARCHITECTURE.md](ARCHITECTURE.md) 6.1 lists
every route.

| Route                                                     | Purpose                                                                                                                         | Needed by |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `POST` · `DELETE /auth/session`                           | Cookie sign-in (4.2)                                                                                                            | 5.1       |
| `GET /v1/me`                                              | Workspace, actor and scopes of the caller                                                                                       | 4.3       |
| Cookie in `authenticate`, CSRF header check               | 4.2                                                                                                                             | all       |
| Static files at `/app`                                    | Serves `packages/web/dist` when `RETAINER_WEB_DIR` is set; the Docker image sets it. Unknown `/app/*` paths return `index.html` | all       |
| `GET /v1/records/:id/assertions`                          | Every assertion for the record, optionally by `field`, with status, actor, `observedAt`, source and reviewer                    | 5.4, 7    |
| `GET /v1/records/:id/events`                              | Events attached to the record, newest first, with `via`, cursor-paginated                                                       | 5.4       |
| `GET /v1/records/:id/timeline`                            | Events, asserted field values and facts, newest first, filtered and cursor-paginated                                            | 5.4       |
| `GET /v1/events/:id/claims`                               | Assertions and facts that cite the event                                                                                        | 5.6       |
| Per-field provenance on `GET /v1/records/:id`             | With `?include=provenance`, each field's winning assertion: actor, `observedAt`, source, and whether a pending assertion exists | 5.4, 7    |
| Review and schema-change pagination                       | Add the contracts below to the existing list routes                                                                             | 5.2, 5.7  |
| `GET /v1/assertions/:id`                                  | Fetch an assertion directly for review deep links, including its current status                                                 | 5.2, 5.4  |
| Review enrichment                                         | Source event summary and current conflicting record reference, as below                                                         | 5.2       |
| Relation references on record reads and queries           | Optional resolved labels alongside existing relation ID values, as below                                                        | 5.3, 5.4  |
| `POST /v1/objects/:object/aggregate`                      | Total and per-column calculations over the records a filter matches                                                             | 5.3       |
| `POST /v1/records/delete-impact`                          | What deleting several records together would cascade to, overlaps counted once                                                  | 5.3       |
| `groupBy` on the aggregate route                          | The same calculations per option of a single-select field, plus the overall result                                              | 5.3b      |
| Saved views: `/v1/objects/:object/views`, `/v1/views/:id` | List, create, read, update and delete views (`ARCHITECTURE.md` 1.4)                                                             | 5.3b      |
| `POST /v1/events/query`                                   | Events of every visible event type, newest first, filtered by `type`, `channel`, `occurredAt` and `linked`, cursor-paginated    | 5.3c      |
| `GET /v1/agent-briefing`                                  | The MCP server instructions, its tools as `tools/list` returns them for the caller, and the guides `get_guide` serves            | 5.8       |
| Participant and `about` labels on event queries           | `include=relationReferences` on per-type and cross-type event queries also names participants, candidates and `about` records   | 5.3, 5.3c |

The v1 read contracts are:

- **Review pages.** Preserve the existing arrays on `GET /v1/review` and add
  `totals` and `nextCursors`, each keyed by `pendingAssertions`,
  `unresolvedParticipants` and `mergeSuggestions`. Accept a separate cursor
  for each collection; each has a limit and deterministic ordering by time
  and ID. Schema changes return `{ changes, total, nextCursor }`, accepting
  `cursor` and retaining the `status` filter. Totals count all matching items,
  not just a page. Define cursors so removing reviewed items does not skip
  remaining work; do not paginate a shrinking inbox by offset.
- **Review details.** List items and direct assertion reads include nullable
  `source: { id, title, occurredAt }` and
  `conflictingRecord: { id, object, label }`. A missing, retracted or no-longer
  conflicting reference is represented as null. Conflict links describe the
  current claim, which the server rechecks on acceptance.
- **Object-scoped keyword lookup.** `POST /v1/objects/:object/query`
  accepts optional `search` text, ANDed with structured filters. Use Postgres
  full-text matching over the existing record search vector, under the same
  workspace/object restrictions. This supports relation pickers and the
  current-object command palette even when the label field is not filterable.
  Global search, ranking and context packs are separate routes.
- **Relation labels.** Record reads and queries support
  `include=relationReferences` (an `include` array on query requests), returning
  one separate response-level map keyed by target ID
  with `{ id, object, label }`, leaving field values as IDs. Resolve targets
  in batches through the shared record-reference presentation path under RLS;
  the UI must not fetch each relation separately. Omit unavailable targets
  and render an unavailable-reference state rather than inventing a label.
- **Other growing collections.** Assertion history, record events, event
  claims and record facts provide cursor pagination and
  `nextCursor`; their screens expose a Next page or Load more control rather than silently stopping
  at the current server limits. Comments page the same way.

Relation filters by target ID already exist in the query engine (`eq` and
`in`); use them for inverse-relation links, respecting `isFilterable`.

Each route lands with API-layer tests (12, layer 3). The cookie and CSRF
rules get tests for: cookie only, header only, both, revoked key, and a
cookie-authenticated write without the CSRF header.

Merge suggestions in `GET /v1/review` carry `records`: the object and label
of each live record in the pair, resolved through `references()`, so the
inbox needs no read per record.

`GET /v1/records/:id/context` serves agents; the app reads it only for Agent
view's **Agent context** tab (5.8).

### 9.2 SDK (MIT)

`@retainer/sdk` exposes a typed method per REST route, with public response
and schema-operation types in `@retainer/shared`. It supports abort signals
and typed API errors. The app uses it with `credentials: 'include'` and the
CSRF header instead of a bearer key.

### 9.3 Shared value validation (MIT)

Extract pure value validation/normalization from `records/values.ts` into
`@retainer/shared`, expressed against public field definitions and settings.
Do not import server code into MIT packages. Cover all field types, nullability,
select options, text limits, real dates and time zones, phone syntax, HTTP(S)
links, nonempty full names, deduplication and multi-value limits. Match current
server behavior: `maxValues` caps the total primary plus additional values.
The shared setting's comment describes the same total-value cap. Keep tenant, uniqueness, relation-target and write-precondition
checks in the server. Preserve existing normalization and API error behavior
when switching the server to the shared helpers.

---

## 10. Testing

Same rules as `ARCHITECTURE.md` section 11: a real database, never a mock.

| Layer      | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | How                                                                                                                              |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Unit       | Field modules: every type round-trips through its shared schema; money to micros; registry completeness; list URL state, columns, paging and footer totals; event list columns; feed filters in the URL, its query and day grouping; comment permissions, order and drafts; which tabs a record has and their counts; the View control; saved views over the URL, board columns and calendar days; schema page descriptions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Vitest                                                                                                                           |
| Component  | Displays and inputs per type, composite list editing, the inline property editor, Escape order and outside clicks in the side sheet                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Vitest and Testing Library                                                                                                       |
| End to end | Sign in; review accept, reject, bulk and keyboard; schema approval; inline and stale record edits; list sort, filters, columns and side sheet; list selection with bulk delete and merge, column totals and editing in the grid; saving a board view with column totals, moving a card and a calendar record from the keyboard, and saving or resetting a view's unsaved filter; ⌘K search across objects, events and facts; record creation and its field errors; delete with cascade warning; suggested and manual merges; deleting an event;                    read-only keys; session replacement; the Records and Activity sidebar groups and event list explanations; activity feed filters; commenting on a company and on a conversation with a retried post, editing and deleting; an agent refused; event page tabs; an `about` link to an event refused; long text and still tabs in the sheet; Agent view | Playwright against the real server and Postgres, a fresh database per test, seeded through the REST API with agent and user keys |

Recording ([recording spec](docs/specs/recording.md) §16.2): unit tests for
how audio becomes parts and for the queue that keeps them until they are
sent (a failed send, a reload, a part already stored, a sliced file);
component tests for Recording settings and AI notes mapping, and for
the player, the transcript's jump to a line and naming a speaker; and an end
to end test that records with a fake microphone, closes the tab, finishes
from a new one, then plays and jumps from the transcript.

Add coverage for inboxes larger than one page (including decisions between
page loads), accurate totals and off-page review links; acceptance that leaves
a newer value current; unique conflicts; partial bulk failures; relation-label
batching; cache refresh after retraction; preserved drafts after stale writes;
and logout followed by another session with requests still in flight. Permission
checks cover admin-only scopes and non-user actors. Shared validation tests
include invalid values previously accepted by composite schemas alone.

End-to-end tests run in CI after layers 1–4.

---

## 11. Open questions

1. **Brand colour** and a name for the app, if it is not just "Retainer".
2. **Cookie holds the key.** Simple and revocable, but a stolen cookie is a
   stolen key until revoked. The alternative is a `sessions` table with
   short-lived tokens. Is the simple version enough for v1?
3. **Schema editing in the UI.** v1 only approves what agents propose. Should
   people be able to propose changes from the schema page?
