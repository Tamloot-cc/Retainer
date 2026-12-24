# Pages

**Status** · Built as v1. How to use it is in the [guide](../pages.md), and how
clients and hosts use it in the [interface](pages-interface.md).

A coding agent writes ordinary HTML once. A teammate can preview it, publish
it and create a link for each client without asking the agent again. A visitor
opens the link without a Retainer account. The page can display information,
run JavaScript and collect answers. Retainer keeps the answers and their source.

Example uses include a public landing page, a personalized weekly report, a
proposal with package selection and an intake questionnaire for an appointment.
A report needs no form. A public survey needs no CRM record.

## 1. Authoring contract

This is the entire quick start a coding agent needs.

> Write one self-contained UTF-8 HTML document with inline CSS and JavaScript.
> Embed images as data URLs. No CDN, external resources, browser storage
> or custom `<base>`. Use absolute HTTPS links for navigation.
> Read optional personalization from `window.retainer.data`. Everything in
> that object is visible to the visitor. Use `textContent` for plain text.
> To collect answers, give controls names and use `method="post" action="submit"`.
> Keep the action relative. Each form can include a hidden field to distinguish
> it from other forms. For a custom result, use `fetch("submit", ...)` with
> `FormData` and request JSON. Check the response before showing success.
> Preview with sample data, then publish and create a link. Preview never
> saves answers.

```html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Appointment intake</title>
<h1>Before your visit</h1>
<p id="welcome"></p>
<form method="post" action="submit">
  <label>What would you like to discuss?
    <textarea name="topic" required></textarea>
  </label>
  <button type="submit">Send</button>
</form>
<script>
  const { name, time } = window.retainer?.data ?? {};
  if (name && time) {
    document.querySelector("#welcome").textContent =
      `Hi ${name}, your appointment is at ${time}.`;
  }
</script>
</html>
```

No client SDK, template language, form registration or answer schema. A plain
form works with JavaScript disabled. Authors can use native HTML validation,
calculations, multiple steps and custom confirmation screens. Parameters
describe what goes **into** the page. HTML controls determine what comes **back**.

## 2. What users do

1. **Author.** Create a draft from an HTML file or source text. Edit or
   replace the source and optional parameters. Save explicitly. The web app
   takes and gives back the file, and never shows its code. No visual builder.
2. **Preview.** Render the draft in isolation with sample inputs or selected
   record values. Label preview outside the document. Simulate submission,
   show the captured fields to the author and discard them. Preview provides
   no real submission credential. Support opening a full-size preview.
   Store a short-lived snapshot of the selected revision and inputs for
   the preview URL. Expire it after 15 minutes or on page deletion.
   Warn about detectable external assets or a conflicting base element.
   Run preview under the same resource restrictions as published HTML.
3. **Publish.** Show what will become available and require an explicit
   publish operation on the reviewed draft revision. Publishing makes a
   version available for links. It does not send anything.
4. **Create link.** Pick Public or Personalized. For a personalized link,
   select a recipient record and optionally related records such as an
   appointment. Fill the generated inputs, review the exact data the visitor
   can see, optionally set an expiry and copy the resulting URL. Reuse a
   public link for many visitors. Create a new link for each intended recipient.
5. **Manage.** The Pages list shows title, publication state and unpublished
   edits. Page details expose Preview, Publish, Create link, Links and
   Submissions. Show version, recipient, expiry and status beside each link.
   Allow copying and revoking it. An expired or revoked link cannot reopen.
6. **Review.** Filter submissions by page, link, version or associated record.
   Show the time, intended recipient, context and submitted fields. Preserve
   repeated answers. Link to accessible records. Render answers as untrusted
   text, including in agent results. Distinguish no responses from a load error.

Follow [DESIGN.md](../../DESIGN.md) and the [localization spec](web-localization.md)
for Retainer controls, including touch, keyboard and RTL. Authors control the
language and layout of their documents. Retainer does not translate their HTML.

## 3. Data and attribution

Pages owns three resources. Use **link** in the UI and APIs for what the
design calls a page instance. A published version is an immutable snapshot
within a page.

| Resource | Retained information |
| --- | --- |
| Page | Workspace, ID, title, draft HTML and parameters, revision, author and edit times, publication state and version history including publisher and time |
| Link | Page and version, opaque public capability, creator and time, public or personalized mode, optional expiry, revocation, recipient and context record IDs, frozen display data and optional source label |
| Submission | Workspace, ID, page, exact version, link, server receipt time, request identity and original named answers |

Every workspace write uses the authenticated Actor. Track the creator,
publisher and link creator independently. A link creator may be an agent.
Creating or copying a link proves neither delivery nor who sent it. A source
label such as “December newsletter” is supplied by the creator. Pages cannot
infer a delivery channel or sender from someone opening a URL.

**Intended recipient and respondent are different facts.** A public response
has no assumed identity. A link issued for Dana still says “Intended for Dana”
if a colleague fills it out. An email typed into the form is self-reported.
V1 never labels a respondent verified. Keep the association even when answers
disagree. Never match, merge or update a CRM record from those answers.

The server resolves the public capability to a workspace, link and version.
Use a dedicated server-controlled system Actor for intake, with the link and
submission as provenance. Never impersonate the publisher, visitor or recipient.
Fields named `actor`, `recipient`, `workspaceId` or `recordId` are just answers.
URL query parameters cannot override attribution. Keep internal IDs and source
labels out of the document unless deliberately included as display data.

## 4. Personalization

The simplest link has empty data. For one-off use, MCP, CLI, REST and the web
app's optional JSON input can supply a JSON object without declaring parameters.
For repeat use, an author can declare inputs once alongside the HTML.

```json
{
  "parameters": [
    { "key": "patient", "label": "Patient", "type": "record",
      "object": "people", "fields": { "name": "first_name" }, "recipient": true },
    { "key": "time", "label": "Appointment time", "type": "text", "required": true }
  ]
}
```

This example assumes the workspace has those object and field keys. Discover
them through the workspace schema. No object name is built in.

- Support text, number, boolean, date and record inputs. Keys are unique.
  Required means present and valid. Zero and false are valid. Dates use
  YYYY-MM-DD. Omit absent optional values.
- A record picker uses a declared object key. Its field map names each output
  key and the stable field key to read. Only explicitly mapped values enter
  the document. A record with no field map supplies context only.
  At most one picker can designate the recipient. It is required for that
  template and makes the link personalized. Other pickers add context.
- With a declaration, all clients send the same typed inputs, using IDs for
  records. Resolve them through authorized CRM reads at link creation. Reject
  unknown inputs, conflicting recipients, duplicate output keys, missing
  required values, unavailable fields and inaccessible or wrong-type records.
  Never fall back to serializing a whole record. Offer actionable field errors.
- Preserve text, numbers, booleans and ISO dates. Render `date_time` as
  date and time with the workspace time zone and offset, a single select
  as its label, full name as display text, money as amount with currency,
  and emails or phones as the primary value only. Reuse Retainer formatters.
  Omit missing optional values. Reject unsupported projections (including
  relations, files, addresses and arbitrary JSON) with the field key and
  supported alternatives. Show the resolved output before issuing a link.
- The example produces `{"name":"Dana","time":"10:00"}` for the HTML above.
  The receptionist selects Dana and enters the time. A second record picker
  could instead supply the time from an appointment.
- Inject a safely serialized snapshot before author scripts run, including
  when values contain HTML or closing script tags. No live CRM reads,
  workspace credentials or write access from the document. Later edits to
  a record do not change an issued link. Issue a new link for fresh data.

## 5. Publication and link lifetime

**Proposed v1 choice** · Pin each link to the published version used at
creation. This refines the earlier idea of automatically updating a stable
URL. The same URL keeps working with the same content. Republishing changes
what new links use. It cannot silently change the questions on an intake
form already sent or break an earlier parameter mapping. Show this consequence
at publish time. Updating existing links in place is deferred.

- Editing a draft never changes a published version. Reject stale saves,
  publishes and link creation against a superseded version. Show the current
  revision so the caller can review and retry.
- Unpublish pauses all links immediately. Publishing again resumes unexpired,
  unrevoked links **on their original versions**. Show how many will resume
  and which versions they serve. Revoke a link to retire it permanently.
  Expiry uses server time. Keep prior submissions readable while paused.
- Check availability on open and again on submission. Serialize intake with
  pause, revocation and deletion. If closure commits first, accept nothing.
  If intake commits first, retain the submission. Closing access cannot
  recall what someone already saw.
- Follow [agent trust §6](agent-trust.md#6-undo) for recoverable deletion.
  Deleting a page hides its history and answers and stops serving all links.
  Restore within 30 days with the same IDs, still unpublished. Show the
  affected counts and how to undo. Individual submissions can also be
  deleted and restored for 30 days. Keep their retry identity so a retry
  cannot resurrect a hidden response. Restoring a page preserves independent
  deletions, revocations and expiries. No automatic expiry of active answers.
  Workspace deletion includes Pages.
- CRM records are [soft-deleted](../../ARCHITECTURE.md#2-write-rules).
  Hide deleted or inaccessible record details and resolve merged records to
  the survivor for navigation and filtering. Preserve the original issued
  association. Neither operation changes previously shared data or stops a
  link. Make this explicit when issuing links and offer revocation in Pages.

## 6. Receiving answers

Keep the copyable link in the address bar. Each GET renders its pinned
version with a fresh, unguessable attempt handle. Inject the first
`<base href="/r/HANDLE/">` before author content so native forms and
`fetch("submit")` resolve to the same scoped endpoint. Reserve this base
for Pages. Avoid a shared recipient cookie or an attempt URL that visitors
accidentally forward. Opening the same link in two tabs starts two attempts.
Bind each handle to its link and version. It remains usable while that link
is active, including during long questionnaires. No write is needed on GET
if the server authenticates the binding statelessly.

- Accept standard URL-encoded and multipart text fields. Preserve names,
  empty strings and repeated values in order as a list of name/value pairs.
  Native unchecked controls are absent. Reject malformed bodies, empty
  submissions, file parts and oversized requests without partial writes.
  Browser validation helps visitors. Stored answers remain unverified input.
- For JavaScript use `fetch("submit", { method: "POST", body: new FormData(form),
  headers: { Accept: "application/json" } })`. Return a minimal JSON receipt
  on success. Native POST uses a 303 redirect to a generic confirmation.
  Never return another response, internal IDs or CRM data. On failure show
  whether to retry or reopen the link. Keep script-managed inputs until
  success. Native failures (including rate limits and maintenance) must
  offer Back and retry guidance without auto-reloading a POST as GET.
  Use private browser history where possible. Do not promise that every
  browser restores input. For uncertain delivery retry the original attempt.
- Deduplicate by attempt and a digest of the ordered decoded name/value
  pairs, independent of multipart boundaries. The same payload on the same
  render returns the same receipt. Changed answers are new submissions,
  never silent overwrites. Give distinct forms a hidden name/value identifying
  the form when their answers could coincide. To intentionally submit
  identical answers again, reopen the original link.
- Commit answers before success. Enforce uniqueness under concurrent retries
  in Postgres, including lost responses after commit. An inactive link or
  deleted response returns unavailable without exposing the earlier receipt.
- Bound request size, field count, submission rate and stored content.
  Proposed starting limits are 512 KiB HTML, 32 KiB display data, 256 fields
  and 128 KiB per answer set. Return explicit limit errors. Confirm limits
  against both hosted and Compose request paths before shipping.

## 7. Integration boundary

Implement a native Pages feature with one service for authoring, publishing,
links and submissions. Keep HTTP, MCP, CLI and UI adapters thin. Follow
[feature boundaries](../../CLAUDE.md#feature-boundaries). Other features call
Pages operations. Pages uses existing record reads and owns its tables,
access checks and lifecycle. No extension installation or new plugin system.

A committed submission is the durable record of `page.submitted`. Expose
a paginated workspace list ordered by server receipt time and submission ID,
with opaque cursors bound to the filters. This is browsing history, with no
promise of lossless event delivery. A future listener needs a commit-ordered
cursor or equivalent before it can safely advance past concurrent writes.
Defer that machinery until there is a consumer.

The existing [change feed](../../packages/server/src/changes/service.ts)
requires an object type and models CRM and schema changes. Do not fabricate
a CRM object or change its contract for Pages. A future Automations trigger
can use Pages operations. **Automations owns listening and acting.** V1
requires no listener, email, notification, CRM mutation, model call or Job.
Pages remains functional if Automations is absent.

## 8. Interfaces required at launch

Web, REST, TypeScript SDK, MCP and CLI ship together. The web app uses the
SDK over REST. Provide discoverable tools, names beside IDs, typed arguments,
pagination, examples and errors explaining the next action. The following
names are proposed. REST paths are relative to `/v1`, CLI to `retainer page`.

| Operation | REST | MCP | CLI |
| --- | --- | --- | --- |
| Browse and inspect | GET /pages and /pages/:id | list_pages, get_page | list, get |
| Author | POST /pages, PATCH /pages/:id | create_page, update_page | create, update |
| Preview | POST /pages/:id/preview | preview_page | preview |
| Publish or close | POST /pages/:id/publish or /unpublish | publish_page, unpublish_page | publish, unpublish |
| Delete | DELETE /pages/:id | delete_page | delete |
| Restore page | POST /pages/:id/restore | restore_page | restore |
| Issue and browse links | POST or GET /pages/:id/links | create_page_link, list_page_links | link, links |
| Inspect and revoke | GET /page-links/:id, POST /page-links/:id/revoke | get_page_link, revoke_page_link | get-link, revoke-link |
| Browse and read answers | GET /page-submissions and /page-submissions/:id | list_page_submissions, get_page_submission | submissions, submission |
| Remove an answer set | DELETE /page-submissions/:id | delete_page_submission | delete-submission |
| Restore an answer set | POST /page-submissions/:id/restore | restore_page_submission | restore-submission |

Include a deleted-items filter for both lists. Offer Restore in the UI and
return the restore deadline with each deletion.

```sh
retainer page create --file intake.html --title "Patient intake" --parameters @inputs.json
retainer page preview PAGE_ID --inputs '{"patient":"PERSON_ID","time":"10:00"}'
retainer page publish PAGE_ID --revision REVISION
retainer page link PAGE_ID --version VERSION --inputs '{"patient":"PERSON_ID","time":"10:00"}'
retainer page submissions --page PAGE_ID
```

CLI reads local files or stdin. MCP accepts source text without requiring a
local filesystem. Get returns source and parameters on request, including a
specified version. Preview returns a short-lived isolated preview URL.
Create link returns a copyable URL. Use existing idempotency conventions for
management writes. Retrying link creation must return the same link.
Keep bearer URLs out of default list output, logs and change events.
Use recoverable protected tokens or reproducible signed URLs so authorized
users can copy links later. Store IDs in idempotency results and recheck
access and link status before returning a URL on replay.

## 9. Operating assumptions and limits

- **Access.** Proposed v1 audience is the workspace. Require read for
  metadata and submissions, write for authoring, preview with real data,
  publishing, issuing or revealing links, revoking, deleting and restoring.
  Enforce source record visibility before projecting data. Explain that copied
  values and responses will be workspace-readable. Restrict v1 projections
  to workspace-visible data. Apply existing credential and tool restrictions.
- **Agent authority.** Under the accepted [agent trust model](agent-trust.md),
  draft edits, pausing, revocation, recoverable deletion and restore are ordinary
  actions. Publishing, resuming public access and issuing or revealing
  bearer links require a trusted agent acting for a permitted user. No extra
  per-action human gate. Until trust ships, use current authorization rules.
  Do not widen unattended tool sets.
- **Automations.** Since 2026-12-24 a job plan may name published pages in
  its grant (`pages`), and its jobs may then issue links to those pages only
  ([jobs-contract.md](jobs-contract.md) §6). Whoever approves the plan makes
  the publishing decision, and adding a page to a live plan needs that
  decision again. The link records the job as its creator. Jobs cannot
  draft, publish, reveal or revoke anything else.
- **Public surface.** Anyone holding an active link can see its display
  data and submit. Use HTTPS in production, no shared cookies, no referrers
  or shared caching, and no access to privileged APIs. Isolate author scripts
  from the app, other links and persistent origin storage. Sandbox preview
  and published documents. Allow inline scripts, styles, embedded images and
  the scoped submission path. Restrict resource loads, forms and fetch
  to those needs. Allow ordinary user navigation to HTTPS destinations.
  Treat authors as trusted to choose what they share.
- **Serving contract.** Serve only Pages routes on the public host. Never
  serve author HTML on the app host. Sandbox with scripts and forms allowed,
  without same-origin privileges. Restrict framing to the Retainer preview
  where needed. A sandboxed fetch can send `Origin: null`. Authorize using
  the handle alone. Return `Access-Control-Allow-Origin: *` without credentials
  only on the public submission endpoint, including errors. Permit its 303
  confirmation destination in the form policy. Preview uses a separate
  non-persisting target. Verify both flows in browsers.
- **Hosted prerequisite.** The current cloud API access log includes
  `$context.path` in `retainer-cloud/infra/aws/api.tf`. Use route templates
  or omit paths for Pages before enabling traffic. Keep raw link, preview
  and attempt tokens out of edge, application and Compose logs. Provide
  Pages-specific maintenance responses for submissions.
- **Storage and deployment.** Proposed v1 stores bounded HTML text and JSON
  in Pages-owned Postgres tables under workspace RLS. Existing [file downloads](../files.md)
  remain attachments. Use a narrow token lookup for public access and the
  existing reviewed database privilege pattern. No anonymous workspace API.
  Generate migrations with `pnpm db:generate`. Hosted routing belongs in
  retainer-cloud, product code in Retainer. Document a separate Pages origin
  for Compose. Fail closed when absent, with a clear setup error.
- **Deferred until requested.** Verified respondents, OTP, visitor accounts,
  custom domains, analytics, live data binding, external assets, file uploads,
  server-side author code, form builders, schemas for answers, templates,
  bulk delivery, built-in notifications and automatic CRM mapping. Intake
  examples illustrate mechanics. V1 makes no claim of patient identity,
  regulatory compliance or suitability for sensitive clinical workflows.

## 10. Acceptance checks

- A coding agent can publish the example through MCP and CLI from the guide.
  A teammate creates two personalized links in the UI without writing code.
  A public report works without parameters, forms or associated records.
- Open both links in one browser, submit in reverse order and forward one.
  Verify exact version, frozen data, intended recipient, context, creator
  and unverified respondent. Try forged attribution fields and query strings.
- Exercise ordinary HTML with JavaScript off and custom fetch with JavaScript
  on. Test Unicode, repeated names, special characters, multiple forms,
  bad inputs, size limits, preview isolation and mobile/RTL management.
  Submit a correction from Back, retry during maintenance, copy the address
  into another tab and verify independent responses. Inspect access logs.
- Test stale revisions, changed parameters, expiry, deletion, republishing
  and revocation while a tab is open. Verify pause and resume across
  versions, restore deadlines, soft-deleted and merged CRM associations,
  and that a restored page stays offline until explicitly published.
- Use real Postgres for RLS, concurrent duplicate POSTs, conflicting retries,
  stable pagination, closure races, restore and lost responses. Check
  permission parity through all clients and test both deployment modes.
- Verify no public read of submissions, no access across workspaces or links,
  no app credentials in the page and no duplicate side effects. With no
  Automation listener, a saved submission remains discoverable after restart.

## 11. Implementation plan

Two PRs in Retainer and one in retainer-cloud. Keep the renderer and intake
together because the HTML it emits determines which link receives each
answer. Ship all management clients together against that tested contract.
Hosted infrastructure has its own repository and deployment.

### PR 1 · Retainer · Publish a page and receive an answer

Build the complete round trip behind a test harness. Leave production routes
unregistered until PR 2 so a merge to main cannot expose a partial feature.

1. Define the shared contracts in `packages/shared` and the Pages service in
   `packages/server/src/pages`. Generate one additive migration for drafts,
   versions, links, preview snapshots and submissions. Include workspace RLS,
   the narrow public lookup, retry uniqueness and indexes for the §2 filters.
2. Implement the management operations in §8 and their REST handlers. Keep
   authorization, projection, attribution, revision checks, link availability
   and restore rules in the service. Use the existing CRM read operations.
3. Build the isolated public HTTP handler for preview, render, submit and
   confirmation. Implement the policies and limits in §§6 and 9. Define the
   Pages origin configuration and which routes each host may serve.
   Keep preview submissions out of the real intake transaction.

**Done when** the §1 example works through the REST handlers and a browser
on two local origins. Test both POST formats, tab isolation, forged fields
and preview with Playwright. Run unit tests and real Postgres tests covering
§10, especially concurrent retries, closure races, restore and workspace
isolation. Verify the migration with Pages disabled.

### PR 2 · Retainer · Ship the workspace workflows and self-hosting

1. Register the management and public handlers on their respective hosts.
   Wire the Lambda entry points, maintenance responses and Compose routing.
   Without a separate configured origin, disable preview, publishing, link
   issuance and public traffic. Explain setup and keep stored responses readable.
2. Implement the SDK, MCP tools and `retainer page` commands in §8. Build
   the web workflows in §2 using the SDK, including parameter editing,
   projection preview, link management, submission review and restore.
   Update the agent guide, CLI and API references, architecture, web and
   self-hosting docs. Include the same working HTML example throughout.
3. Exercise the full §10 workflow across clients. Create via MCP, edit and
   publish via CLI, issue links in the UI, submit in a browser and compare
   the results across all clients. Check denied operations too. Verify
   Hebrew, RTL and touch layouts, run `pnpm test:web` and `pnpm test:docker`,
   and smoke-test an installation without a Pages origin.

**Done when** a Compose operator can follow the guide from a clean install
through a saved response and a restart. Verify the hosted deployment still
serves the existing app with Pages disabled. Release the SDK and CLI through
the normal package release process and check the installed CLI before
announcing availability.

### PR 3 · retainer-cloud · Enable the hosted origin

Prepare alongside PR 2 once the host contract is stable. Deploy after the
Retainer build containing PR 2 is live.

1. Provision the separate HTTPS origin, route only Pages traffic, configure
   request limits and omit token-bearing paths from logs. Include the Pages
   routes in the deploy script's maintenance switch and recovery path.
2. Before issuing customer links, use synthetic data to verify host separation,
   preview, native and scripted submissions, maintenance and retry, revocation
   and log redaction. Check the hosted app and API still work normally.

**Rollback** by disabling new publishing and link issuance and routing the
public host to the Pages maintenance response. Preserve the database, link
identities and management access. Verify previously accepted submissions
remain readable and retrying the same attempt after recovery adds no duplicate.

No v1 PR changes Automations or the CRM change feed. The listener and its
delivery guarantees belong to the first Automations feature that needs them.
