import type { PageParameter } from './pages.js';

/** The whole authoring contract (docs/specs/pages.md §1), which every client shows. */
export const PAGE_AUTHORING = [
  'Write one self-contained UTF-8 HTML document with inline CSS and JavaScript.',
  'Embed images as data URLs. No CDN, external resources, browser storage or custom <base>. Use absolute HTTPS links for navigation.',
  'Read optional personalization from window.retainer.data. Everything in that object is visible to the visitor. Use textContent for plain text.',
  'To collect answers, give controls names and use method="post" action="submit". Keep the action relative. Each form can include a hidden field to distinguish it from other forms.',
  'For a custom result, use fetch("submit", ...) with FormData and request JSON. Check the response before showing success.',
  'Preview with sample data, then publish and create a link. Preview never saves answers.',
] as const;

/** The document in docs/specs/pages.md §1. */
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
  const { name, time } = window.retainer?.data ?? {};
  if (name && time) {
    document.querySelector("#welcome").textContent =
      \`Hi \${name}, your appointment is at \${time}.\`;
  }
</script>
</html>
`;

/** What fills the example: a person, and a time typed for each link. */
export const EXAMPLE_PAGE_PARAMETERS: PageParameter[] = [
  {
    key: 'patient',
    label: 'Patient',
    type: 'record',
    object: 'people',
    fields: { name: 'name' },
    recipient: true,
  },
  { key: 'time', label: 'Appointment time', type: 'text', required: true },
];
