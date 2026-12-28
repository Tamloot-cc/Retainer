# Pages, agent first

**Status** · Accepted 2026-12-28. Both PRs of §11 are
built. Screens are in the
[design canvas](https://claude.ai/artifact/RCrKzMdVHsPfb3Vs2DFhdX) (private to
the maintainers). This replaces [pages.md](pages.md) §§2, 4, 5 and 8. The public
host, its isolation and how answers are received stay as they are, except where
§§4 and 5 say so.

A person asks their own agent for a page. The agent writes it, sees it filled
with a real record, and gives back a link. The person looks at it in Retainer
and decides: publish, share, stop, delete. Nobody types HTML, maps fields or
fills inputs in the web app.

## 1. What was wrong

- **Many steps for one result.** One patient's page takes `create_page`,
  `preview_page`, `publish_page` and `create_page_link`. The agent carries a
  revision, a version, inputs and reviewed data from call to call. There are
  17 page tools.
- **Every fix resends the page.** `update_page` takes the whole document. The
  clinic's letter is 42 KB, and its guide is 489 KB because its images are
  inside the HTML. No chat agent can rewrite that.
- **Links go stale.** A link is a frozen copy of the record, so each change
  needs a new link and the one already sent stays wrong.
- **The web app asks a person to do an agent's work.** It has a field mapping
  form, sample inputs and a record picker, and shows the page last.

## 2. Decided

1. A link reads its record each time it opens. A change to the record shows
   at once to anyone holding the link.
2. A change to the page itself stays private until it is published. Then every
   link shows the new version.
3. The person's own agent, over MCP or the CLI, is the main way to make and
   change pages. The web app is for viewing and deciding.
4. **No person in the loop.** Creating, publishing and sharing a page never wait
   for a person. Any caller who may write may do all of it, trusted or not.
   What makes this safe is that it can be taken back: versions, unpublish,
   stop a link, and restore for 30 days. Do not add an approval here.

## 3. The model

A **page** has a title, HTML, optional files, and at most one record type with
the list of its fields that visitors may see.

```json
{ "title": "Treatment plan", "object": "patient",
  "fields": ["name", "treatmentMethod", "quotedPrice"] }
```

- `window.retainer.data` has one value per listed field, under the field's API
  name when the page was saved. Retainer stores the field's stable key, so
  renaming the field later does not break the page.
- The list is the whole permission. A field that is not listed never reaches a
  visitor. The object and fields belong to a version: a field added to a draft
  is not exposed until that draft is published.
- A page without an object is the same for everyone.
- Text that belongs to one person is a field on their record. Text, number,
  date and boolean parameters go away.

A **link** is a page and a record, or just a page when it has no object. There
is one open link for each pair. Asking again returns the same address. Link
labels, expiry, extra context records and several public links for one page go
away until someone needs them.

A **version** is made by each publish. The draft is always the next one.

## 4. Reading the record live

`GET /p/:token` finds the link, reads the listed fields of its record under
row-level security, and renders the published version. It shows
only the field kinds in `pages/fields.ts`: only workspace-visible values, never a
person's private memory. Nothing is cached. An open tab changes on reload.

| Case | What a visitor gets |
| --- | --- |
| Field is empty or was removed | The name is absent. The page must cope |
| Record deleted | Page unavailable. Restoring the record brings it back |
| Record merged | The surviving record's values |
| Object changed or removed, page unpublished or link stopped | Page unavailable |

**Answers.** A form can be sent long after the page opened. The attempt handle
names the version the visitor saw, and the answer keeps that version and the
listed values as they were when it arrived. Those can differ from what the
visitor read if the record changed in between.

## 5. MCP: 7 tools in place of 17

| Tool | What it does |
| --- | --- |
| `list_pages` | Pages and their state. With `record`, the pages that fit it and whether each is shared |
| `get_page` | Details and versions. `source` returns the HTML, in parts when long. `record` returns the filled values and a preview |
| `save_page` | Creates or changes the draft. `publish: true` also publishes it |
| `publish_page` | Makes the draft live on every link |
| `share_page` | The permanent address for a page, or for a page and a record |
| `change_page` | `unpublish`, `stop_link`, `use_version`, `delete`, `restore`, `delete_answer`, `restore_answer` |
| `list_page_answers` | Answers by page or record. With `id`, one in full |

**`save_page` is the whole authoring loop.** Without `id` it creates. With `id`
it takes the `revision` the agent read and any of (`file` and `files` come
with PR 2):

- `edits`: a list of `{ oldText, newText }`. Each `oldText` must occur exactly
  once. All edits apply or none do, and the error names the one that failed.
- `html`: the whole document, or `file`: the ID of an HTML file uploaded with
  `create_file_upload`, so a large page never passes through the model.
- `title`, `object`, `fields`, `files`.

Every save answers with what the agent needs next, with no second call:

```json
{ "id": "…", "revision": 7, "state": "draft", "unpublishedChanges": true,
  "openInRetainer": "https://…/pages/…",
  "preview": { "url": "https://…/preview/…", "expiresAt": "…",
    "record": { "id": "…", "label": "Dana Levi" },
    "data": { "name": "Dana Levi", "treatmentMethod": "Aligners" },
    "empty": ["quotedPrice"] },
  "warnings": [] }
```

- `preview.url` opens for 15 minutes without signing in, so the agent can look
  at the page in its own browser. `openInRetainer` is the one for the person.
- `empty` lists fields this record has no value for.
- **Choosing the record.** The caller's `record`, else the one last previewed,
  else the most recently updated record with the most listed fields filled.
  With no records, `preview.data` is empty and the answer says so.

**`share_page`** takes `id` and, for a page with an object, `record`. Sharing a
page that was never published publishes it. If the draft has newer changes,
it returns the link with `unpublishedChanges: true` and does not publish them.

**Permission.** Every one of these is an ordinary write (§2). There is no
`trust_required` in Pages, and the change is recorded as the caller's own.
`stop_link` is the only final one: sharing again makes a new address. A preview
needs only read access, since it shows its reader what they can already see.

**What the guide says.** Act on a clear request, and say what is live now. Do
not ask for approval or for a click. Say which fields visitors see, and that
later changes to those fields show on the same link.

### One request, end to end

> "Make a treatment plan page for patients and give me Dana's link."

1. `describe_schema`, `get_guide("pages")`
2. `save_page({ title, html, object: "patient", fields: […] })`: looks at
   `preview.url`
3. `save_page({ id, revision, edits: […] })`: fixes what looked wrong
4. `share_page({ id, record })`: gives the person Dana's link

Next week, "Yossi's link" is one call. "Make the button green" is a `save_page`
with one edit and `publish: true`, and every link sent so far shows it.

## 6. CLI: a page is a folder

A coding agent works best on files, so the CLI moves a page to and from disk.

```sh
retainer page pull <page> [dir]        # index.html, its files and page.json
retainer page push [dir] [--record <id>] [--publish]
retainer page share <page> [--record <id>]
```

`page.json` holds the ID, revision, title, object and fields. The first `push`
of a folder needs `page.json` with a title. It creates the page and writes the
ID back. A `push` after someone else saved is refused with the current
revision. `push` prints the same result as `save_page`.

| Command | Same as |
| --- | --- |
| `page list [--record <id>]`, `page show <page> [--record <id>]` | `list_pages`, `get_page` |
| `page pull`, `page push` | `get_page`, `save_page` |
| `page publish <page> --revision <n>`, `page share` | `publish_page`, `share_page` |
| `page unpublish`, `stop-link`, `use-version`, `delete`, `restore` | `change_page` |
| `page answers [--page <id>] [--record <id>]`, `page answer <id> [--delete \| --restore]` | `list_page_answers`, `change_page` |

REST and the SDK carry the same operations. The old commands, tools and routes
are removed in the same release.

## 7. Files beside the page

`<img src="logo.png">` works when `logo.png` is one of the page's files.
Retainer serves it from the page's own address, under the same link, preview
and version. Images, fonts, CSS and scripts are allowed. Loading from any
other site stays blocked.

- Files use Retainer's file storage and belong to a version, so publishing or
  going back moves the page and its files together.
- Over MCP, upload with `create_file_upload`, then pass
  `files: [{ name, file }]`. The CLI's `push` does this for the folder.
- The HTML limit stays 512 KB. Files allow 4 MB each, because hosted answers go
  through a function that returns at most 6 MB, and 10 MB for a page. Names are
  flat, with no subfolders.
- A long document can also be uploaded and passed as `file` in place of `html`.
- A server without file storage refuses `files` and says why. Images as data
  URLs keep working.

## 8. The web app: look and decide

There are no text fields on these screens.

**A page** opens on its overview. One page is given to many people, so the first
question is who has it, not what it looks like (changed 2026-12-28; until then
the page itself filled this screen).

- **Now**: a small picture of what visitors see, which version is live, and
  whether a newer draft waits. **Open page** shows the live version, **Review
  draft** the draft, and **Publish changes** makes the draft live for everyone.
- **Shared with**: each link, with the record it was made for, when it was last
  answered, Copy link and Stop sharing. A name opens the page as that person
  sees it. A page that is the same for everyone has one link, so its picture is
  larger and there is no one to list.
- **Versions**: the newest three and the live one, then all of them.
- **Answers** is a tab, shown only when there are any.

**Publish** is for everyone and **Share** is for one record, so they stay two
buttons. **Share** asks for whom: a record shown by default is a guess, and must
never become a link by itself.

**The page itself** fills its own screen, on the record §5 would choose, with a
name at the top that switches it. While an agent works, both screens show each
saved draft within a few seconds. **Edit with agent** opens the chat here,
beside the page. The overview's menu has **Copy for my agent** (a short prompt
with the page's name and ID), Unpublish and Delete. Viewers see everything and
change nothing.

**A record** lists the pages made for its type, each with Share or Copy link and
Stop sharing, and the answers sent through its links.

**Pages** lists title, record type or Everyone, how many it is shared with and
how many answers it has. A badge marks only a draft, an unpublished page or
unpublished changes. **New page** shows a prompt to copy into the person's own
agent. With PR 2 it opens the chat with a page starter when the workspace has an
agent. Answers across all pages are read over MCP, REST or the CLI: on a screen,
answers away from their questions say little.

Removed: the Content, Preview and Links tabs, HTML upload and download, the
field mapping form, sample text, JSON inputs and the Create link form.

## 9. Automations and the chat

- `pages.link` takes `{ page, record }` and returns the same address each time.
  An automation writes to the record, and the page follows. It no longer
  compares values or replaces links. The plan still names its pages and must
  be allowed to read the record.
- The workspace agent in web chat gets the same seven tools. It cannot upload
  files, so it uses inline SVG and data URLs. Jobs, tasks, voice agents and extensions still get only `pages.link`.

## 10. Risks we accept

- **A mistake on a record is public at once** to whoever holds its link. The
  field list limits what can leak, and a link can be stopped.
- **A published redesign changes links already sent**, including open forms.
  Answers keep their version, and `use_version` goes back.
- **A link is a key.** Anyone who gets it can read the record's listed fields
  for as long as it is open. Today they see only a copy.

## 11. Delivery

**PR 1 · Live pages for agents and the web app.** §§3 to 6 without files, §8
without the chat panel, `pages.link`, guides and docs. These change one
contract, so they ship together. Existing pages keep their IDs. For each record
the newest link stays open and older ones are stopped.

**PR 2 · Files and chat.** §7, page tools in web chat, **Edit with agent** and
the starter.

**The clinic, with PR 1.** Its letter takes six texts through links: fit,
reason, brief, findings, exam and alternative. Add them as patient fields, have
the automation write them, and republish the letter. Check first who holds the
open links, because this changes or stops them.

**Then** a CLI release. The published CLI cannot use the new commands before it.

## 12. Acceptance checks

- From Claude Code over MCP, and again with only the CLI: the §5 request ends
  with a working link, and a follow-up edit appears on that same link.
- Change a price on the record and reload the link: the new price shows. A
  field added to the draft does not show until publish.
- Two agents save from the same revision: one wins, the other gets the current
  revision. Two concurrent shares of one record return one address.
- An edit whose text is missing or repeated changes nothing.
- Deleted, restored and merged records; removed fields; stopped links.
- An answer sent after a publish keeps the version its visitor opened.
- An agent nobody trusted saves, publishes, shares and stops a link. A Viewer
  can read and preview, and is refused the rest.
- The page and record screens in Hebrew, on a phone, and as a Viewer.

## 13. Later

Lists of related records, such as a patient's visits; fields from a linked
record; pages shown inside an MCP client; expiry and labels for links.
