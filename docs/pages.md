# Pages

Publish an HTML page, share it by link and read what people answer. Visitors
need no account. You or your agent writes the HTML; Retainer hosts it, keeps
every published version and records who each link was made for.

Pages needs its own web address. On your own server,
[set it up first](self-hosting.md#pages).

## Write a page

Write one complete HTML document with its styles, scripts and images inside it:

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

- **Images** go in as data URLs. The page can't load anything from a CDN or
  another site, use browser storage, or set its own `<base>`.
- **Answers** come from named controls in a form with
  `method="post" action="submit"`. Keep the action relative. With several
  forms on a page, add a hidden field to each to tell them apart.
- **Personal details** come from `window.retainer.data`. The visitor can see
  everything in it. Show it with `textContent`.
- **A custom result** uses `fetch("submit", { method: "POST", body, headers: { accept: "application/json" } })`.
  Check that the response is OK before you say it was sent.

## Personalize it

Declare what each link fills in. This is the example's `inputs.json`:

```json
[
  {
    "key": "patient",
    "label": "Patient",
    "type": "record",
    "object": "patient",
    "fields": { "name": "name" },
    "recipient": true
  },
  { "key": "time", "label": "Appointment time", "type": "text", "required": true }
]
```

A record input takes a record's ID and shows only the fields you map. The
`recipient` is the person the link is for. In the web app these are under
**Personalize each link**. A page that is the same for everyone needs none.

## From draft to answers

In the web app, open **Pages** and choose your HTML file. To change a page, download
its file, edit it and replace it, or ask your agent. With the CLI:

```sh
retainer page create --file intake.html --title "Patient intake" --parameters @inputs.json
retainer page preview <page> --inputs '{"patient":"<record>","time":"10:00"}'
retainer page publish <page> --revision 1
retainer page link <page> --version 1 --inputs '{"patient":"<record>","time":"10:00"}'
retainer page submissions --page <page>
```

An agent on MCP reads `get_guide("pages")` and uses `create_page`,
`preview_page`, `publish_page`, `create_page_link` and
`list_page_submissions`. The [SDK](sdk.mdx#publish-a-page) has the same
operations.

- **Preview** opens for 15 minutes without signing in. Its form saves nothing.
- **Publishing sends nothing.** Copy the link and send it yourself.
- **The link you checked is the link you get.** If a record changes between the
  check and the link, Retainer refuses it and asks you to check again. The CLI
  does this with `--reviewed`, which takes the preview's `data`.
- **An agent** needs **Can act for me** to publish, make a link or reveal its
  address. It can always draft and preview.

## What to know

- A link keeps the version and the details it was made with, even after you
  publish an edit or the record changes. Make a new link to use the edit.
- **Anyone with a link can open it and answer.** Retainer shows who the link
  was made for. It doesn't check who answered.
- Unpublishing pauses every link, and publishing again reopens them. Revoking
  closes one link for good.
- A deleted page or set of answers can be restored for 30 days.
- Answers stay in Pages. They don't change a record or start an automation.
