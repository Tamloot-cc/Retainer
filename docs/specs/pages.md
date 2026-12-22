# Pages

**Status** · Proposed v1. Native Retainer feature. No implementation yet.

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
   needs a file picker and plain source editor. No visual builder.
2. **Preview.** Render the draft in isolation with sample inputs or selected
   record values. Label preview outside the document. Simulate submission,
   show the captured fields to the author and discard them. Preview provides
   no real submission credential. Support opening a full-size preview.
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
| Submission | Workspace, ID, ordered position, page, exact version, link, server receipt time, request identity and original named answers |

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
  key and the stable field key to read. Only explicitly selected scalar values
  enter the document. A record with no field map supplies context only.
  At most one picker can designate the recipient. It is required for that
  template and makes the link personalized. Other pickers add context.
- With a declaration, all clients send the same typed inputs, using IDs for
  records. Resolve them through authorized CRM reads at link creation. Reject
  unknown inputs, conflicting recipients, duplicate output keys, missing
  required values, unavailable fields and inaccessible or wrong-type records.
  Never fall back to serializing a whole record. Offer actionable field errors.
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
- Revocation stops one link. Expiration uses server time. Unpublishing
  disables the page and permanently revokes outstanding links across all
  versions. Republishing never revives them. Keep prior submissions readable.
- Check availability on open and again on submit, including an already open
  tab. Serialize submission against revocation, unpublishing and deletion.
  If closure wins, accept nothing. If submission wins, preserve the receipt
  under the normal retention rules. A visitor may retain anything already seen.
- Delete requires an unpublished page, explicit confirmation of the page and
  a count of affected links and responses. Reject stale confirmation. Delete
  its versions, links and submissions together. Support deleting an individual
  submission without deleting the page. Preserve retry protection for its
  outstanding request without retaining answers. No background expiry of
  answers in v1. Workspace erasure includes Pages.
- A record association is independent of the frozen values. Hide inaccessible
  record details. On record erasure revoke associated links and remove the
  erased reference and its personalized snapshot. Arbitrary copied text and
  answers cannot reliably be traced to a record. Document that limitation and
  expose the relevant submissions for review before erasure.

## 6. Receiving answers

Serve a public link from a dedicated origin separate from the app and its
cookies. Resolve a high-entropy link token into a fresh, short-lived render
URL ending in a slash. Its opaque handle binds the link, version and a fresh
submission attempt. A relative POST to `submit` resolves under that handle.
This is why the quick start uses `submit` instead of the earlier `/submit`.
Two open tabs must never depend on a shared “current recipient” cookie.
Refresh the original link to start another response.

- Accept standard URL-encoded and multipart text fields. Preserve names,
  empty strings and repeated values in order as a list of name/value pairs.
  Native unchecked controls are absent. Reject malformed bodies, empty
  submissions, file parts and oversized requests without partial writes.
  Browser validation helps visitors. Stored answers remain unverified input.
- For JavaScript use `fetch("submit", { method: "POST", body: new FormData(form),
  headers: { Accept: "application/json" } })`. Return a minimal JSON receipt
  on success. Native POST uses a 303 redirect to a generic confirmation.
  Never return another response, internal IDs or CRM data. On failure show
  whether to retry or reopen the link. Do not clear a script-managed form
  until success.
- One accepted submission per render attempt. Identical retries return the
  same receipt. Different answers on a spent attempt return a conflict.
  Compare decoded entries, independent of multipart boundaries. Separate
  opens can submit identical answers. Multiple forms on one page are
  alternatives in v1. Combine multiple steps into one final submission.
- Persist answers and their position atomically before success. Enforce
  uniqueness in Postgres under concurrent requests. A timeout after commit
  must not duplicate answers. After link closure, return unavailable without
  revealing a prior receipt. Expired attempts require a new open.
- Bound request size, field count, submission rate and stored content.
  Proposed starting limits are 512 KiB HTML, 32 KiB display data, 256 fields
  and 128 KiB per answer set. Return explicit limit errors. Confirm limits
  against both hosted and Compose request paths before shipping.

## 7. Integration boundary

Implement a native Pages module with one service for authoring, publishing,
links and submissions. Keep HTTP, MCP, CLI and UI adapters thin. Follow
[feature boundaries](../../CLAUDE.md#feature-boundaries). Other features call
Pages operations. Pages uses existing record reads and owns its tables,
access checks and lifecycle. No extension installation or new plugin system.

A committed submission **is** the durable occurrence of `page.submitted`.
Expose an ordered workspace submission list with an opaque `after` cursor,
bounded pages and stable IDs. Allocate positions in commit order per workspace
so concurrent writes cannot skip a late commit. Consumers can resume, dedupe
by submission ID and fetch details under current access. Deleted answers
are unavailable. No separate queue, webhook dispatcher or delivery guarantee.

The existing [change feed](../../packages/server/src/changes/service.ts)
requires an object type and models CRM and schema changes. Do not fabricate
a CRM object or change its contract for Pages. A future Automations trigger
can consume the Pages list. **Automations owns listening and acting.** V1
requires no listener, email, notification, CRM mutation, model call or Job.
Pages remains functional if Automations is absent.

## 8. Interfaces required at launch

Web, REST, TypeScript SDK, MCP and CLI ship together. The web app uses the
SDK over REST. Provide discoverable tools, names beside IDs, typed arguments,
pagination, examples and errors explaining the next action. The following
names are proposed. REST paths are relative to `/v1`, CLI to `retainer pages`.

| Operation | REST | MCP | CLI |
| --- | --- | --- | --- |
| Browse and inspect | GET /pages and /pages/:id | list_pages, get_page | list, get |
| Author | POST /pages, PATCH /pages/:id | create_page, update_page | create, update |
| Preview | POST /pages/:id/preview | preview_page | preview |
| Publish or close | POST /pages/:id/publish or /unpublish | publish_page, unpublish_page | publish, unpublish |
| Delete | DELETE /pages/:id | delete_page | delete |
| Issue and browse links | POST or GET /pages/:id/links | create_page_link, list_page_links | link, links |
| Inspect and revoke | GET /page-links/:id, POST /page-links/:id/revoke | get_page_link, revoke_page_link | get-link, revoke-link |
| Browse and read answers | GET /page-submissions and /page-submissions/:id | list_page_submissions, get_page_submission | submissions, submission |
| Remove an answer set | DELETE /page-submissions/:id | delete_page_submission | delete-submission |

```sh
retainer pages create --file intake.html --title "Patient intake" --parameters @inputs.json
retainer pages preview PAGE_ID --inputs '{"patient":"PERSON_ID","time":"10:00"}'
retainer pages publish PAGE_ID --revision REVISION
retainer pages link PAGE_ID --version VERSION --inputs '{"patient":"PERSON_ID","time":"10:00"}'
retainer pages submissions --page PAGE_ID
```

CLI reads local files or stdin. MCP accepts source text without requiring a
local filesystem. Get returns source and parameters on request, including a
specified version. Preview returns a short-lived isolated preview URL.
Create link returns a copyable URL. Use existing idempotency conventions for
management writes. Retrying link creation must return the same link.
Keep bearer URLs out of default list output, logs and change events.

## 9. Operating assumptions and limits

- **Access.** Proposed v1 audience is the workspace. Require read for
  metadata and submissions, write for authoring, preview with real data,
  publishing, issuing or revealing links, revoking and deleting. Enforce
  source record visibility before projecting data. Explain that copied
  values and responses will be workspace-readable. Restrict v1 projections
  to workspace-visible data. Apply existing credential and tool restrictions.
- **Public surface.** Anyone holding an active link can see its display
  data and submit. Use HTTPS in production, no shared cookies, no referrers
  or shared caching, and no access to privileged APIs. Isolate author scripts
  from the app, other links and persistent origin storage. Sandbox preview
  and published documents. Allow inline scripts, styles, embedded images and
  the scoped submission path. Block external requests, framing by unrelated
  sites and service workers. Test native POST and fetch under the actual
  sandbox and origin policy. Treat authors as trusted to choose what they
  share. Never expose a generic credentialed proxy.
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
- Test stale revisions, changed parameters, expiry, deletion, republishing
  and revocation while a tab is open. Old versions remain intelligible.
- Use real Postgres for RLS, concurrent duplicate POSTs, conflicting retries,
  commit-order pagination, closure races, erasure and lost responses. Check
  permission parity through all clients and test both deployment modes.
- Verify no public read of submissions, no access across workspaces or links,
  no app credentials in the page and no duplicate side effects. With no
  Automation listener, a saved submission remains discoverable after restart.
