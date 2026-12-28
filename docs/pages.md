# Pages

Ask your agent for a page, get a link, and read what people answer. Visitors
need no account. A page can show a record from your workspace, such as a
patient's treatment plan, and it always shows the record as it is now.

Pages needs its own web address. On your own server,
[set it up first](self-hosting.md#pages).

## Ask for one

> Make a treatment plan page for patients and give me Dana's link.

Any agent connected to Retainer can do this, over MCP or the CLI. It writes the
page, looks at it filled with a real record, and gives you the link. Nothing
waits for approval.

Later, "Yossi's link" is one more request. "Make the button green" changes every
link already sent. When Dana's price changes on the record, Dana's link shows
the new price by itself.

In the web app, **Pages** is for looking and deciding. The list says who each
page is for, how many people have it, and how many answers came back. Open one
to see who it is shared with, its versions, and a small picture of it:

- **Share** asks who it is for, then copies their link.
- **Open page** shows it whole, as a visitor sees it. A name under **Shared
  with** opens that person's.
- **Publish changes** makes the newest draft live on every link.
- **Edit with agent** opens a chat beside the page, and each change shows there
  at once.
- **Answers** appears once someone has answered.

A record lists the pages made for its type, and the answers sent through its
links.

## How a page is written

A page is one complete HTML document. Its styles and scripts go inside it, or in
files beside it:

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
  const { name } = window.retainer?.data ?? {};
  if (name) document.querySelector("#welcome").textContent = `Hi ${name}`;
</script>
</html>
```

- **Files** such as images, fonts, CSS and scripts sit beside the page:
  `<img src="logo.png">` shows the page's own `logo.png`. A file takes up to
  4 MB, all of them up to 10 MB, and there are no subfolders. They publish and
  go back with the page. Without [file storage](self-hosting.md) on the server,
  use data URLs instead.
- **Nothing else loads.** The page can't load anything from a CDN or another site, use browser storage, or set its own `<base>`.
- **Answers** come from named controls in a form with
  `method="post" action="submit"`. Keep the action relative. With several
  forms on a page, add a hidden field to each to tell them apart.
- **The record** comes from `window.retainer.data`. The visitor can see
  everything in it. Show it with `textContent`. A field with no value is
  absent, so the page must cope without it.
- **A custom result** uses `fetch("submit", { method: "POST", body, headers: { accept: "application/json" } })`.
  Check that the response is OK before you say it was sent.

What fills it is one record type and the list of its fields:

```json
{
  "object": "patient",
  "fields": ["name"]
}
```

Only the listed fields ever reach a visitor. Text written for one person belongs
in a field on their record. A page that is the same for everyone needs neither.

## With MCP

An agent reads `get_guide("pages")`. The tools are `list_pages`, `get_page`,
`save_page`, `publish_page`, `share_page`, `change_page` and
`list_page_answers`. `save_page` returns a preview address that opens for 15
minutes without signing in, and takes small text edits, so a fix never resends
the whole document. To add files, upload each with `create_file_upload` and
`finalize_file`, then pass `files: [{ "name": "logo.png", "file": "<file ID>" }]`.
The list replaces the one before it. A long document can be uploaded too, and
passed as `file` in place of `html`. The agent in Retainer's own chat has the same
tools, but can't upload files.

## With the CLI

A page is a folder with `index.html`, `page.json` and the files it uses. For a new page, write both
files. `page.json` needs a title, and the object and fields if there are any:

```json
{ "title": "Patient intake", "object": "patient", "fields": ["name"] }
```

```sh
retainer page push intake
retainer page share <page> --record <record>
retainer page pull <page> intake
retainer page push intake --publish
retainer page answers --page <page>
```

`push` uploads the files that changed, prints the preview address and writes the page's ID into `page.json`. If
someone else saved since you pulled, it is refused and changes nothing. The
[SDK](sdk.mdx#publish-a-page) has the same operations.

## What to know

- **Anyone with a link can open it and answer.** Retainer shows whose link it
  was. It doesn't check who answered.
- **A change to the record shows at once** to whoever holds its link. A change
  to the page itself stays private until it is published.
- There is one link for each page and record, and its address never changes.
  Stop sharing closes it for good, and sharing again makes a new address. After
  two records are merged, both of their addresses work until you stop either one.
- Sharing a page for the first time publishes it. Retainer never sends the link.
- Unpublishing pauses every link, and publishing again reopens them.
- You can go back to an earlier version. A deleted page or set of answers can be
  restored for 30 days.
- An answer keeps the version its visitor saw. Answers stay in Pages. They don't
  change a record or start an automation.
