/** The whole authoring contract (docs/specs/pages-agent-first.md), which every client shows. */
export const PAGE_AUTHORING = [
  'Write one UTF-8 HTML document. CSS and JavaScript go inline, or in files beside it.',
  'Images, fonts, stylesheets and scripts can be files beside the page, loaded by plain name, such as <img src="logo.png">. Small images can be data URLs. No CDN, external resources, browser storage or custom <base>. Use absolute HTTPS links for navigation.',
  'Read the record from window.retainer.data. A field with no value is absent, so the page must cope without it. Everything in that object is visible to the visitor. Use textContent for plain text.',
  'To collect answers, give controls names and use method="post" action="submit". Keep the action relative. Each form can include a hidden field to distinguish it from other forms.',
  'For a custom result, use fetch("submit", ...) with FormData and request JSON. Check the response before showing success.',
] as const;

/** The document in docs/pages.md. */
export const EXAMPLE_PAGE_HTML = `<!doctype html>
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
  if (name) document.querySelector("#welcome").textContent = \`Hi \${name}\`;
</script>
</html>
`;

/** What fills the example: a person's name. */
export const EXAMPLE_PAGE_FIELDS = { object: 'person', fields: ['name'] };
