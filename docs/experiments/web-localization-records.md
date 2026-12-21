# Web localization — records, fields and schema

The remaining records-owned group covers record pages and sheets, create
and inline editors, record actions and confirmations, relations, assertion
history, fact and comment panels, agent context, provenance, the review
inbox and Simple Home preview, and schema object lists, field details,
diagram and change history. The product labels resolve with the active
Lingui instance. Machine keys, API field names, IDs, schema labels and
option values remain stored exactly as before.

The records catalog includes names of field types and schema operation
descriptions. Callers outside the group can pass the active I18n instance
to the pure display helpers. Field, actor and record types use descriptors
at their display boundary. A CRM Record uses context separate from the
recording action, and the review Accept action uses context separate from
accepting an invitation.

## Reproduction

Use the normal built app, key-mode sign-in and synthetic fixture in
`packages/server/e2e/localization-records.spec.ts`. The fixture creates a
company named **דנה Levi · Acme Q4** with a number field and mixed-label
select field, an agent-proposed value and a fact. It exercises the record,
select picker, assertion history, facts, schema field sheet and review
inbox in both languages at 1440 and 320 CSS pixels. The test switches
through the real language menu, inspects field action accessible names
including direction isolates, checks focus return and verifies the PATCH
field key and option value and the final stored data. Screenshots go to
the normal Playwright output directory.

## Checks and error handling

The localized unit test toggles Markdown for a field whose stored label
contains both scripts, then activates Hebrew in place. The same action
control stays mounted and its exact translated accessible name includes
the original label. Existing unit coverage exercises create/edit,
validation, duplicate merge, delete, provenance, comments, schema flags
and record menu interactions. Existing browser selectors for field
actions now match the full names including the isolated labels.

Read failures use the shared localized query-error UI. Write errors use
stable status/code handling with corrective hints and instructions to
check current state when the result is uncertain. Create-form field
errors use their structured field keys and types to give actionable
guidance while retaining draft and focus. Schema changes expose affected
records when the API supplies them; the general failure provides
localized recovery guidance. Structured validation reason codes would
enable more specific error messages than the current type-based hints.
