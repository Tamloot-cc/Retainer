# Web localization handoff — shell entry

This is the first shell flow after the foundation (#470), following
[the localization spec](../specs/web-localization.md#6-hand-off-a-migrated-area).
The preview flag stays off by default.

## Group and routes

- Shell entry at `/app/` and `/app/sign-in` in accounts and key modes.
  This includes Google and Microsoft, passkeys, cookie/session startup, and
  provider and API-key failures.
- `/app/invite/<token>`, the invitation list, wrong-account guidance, invitation
  acceptance, workspace creation (self-hosted and hosted), and workspace
  access denied at `/app/w/<slug>/`.
- Hosted workspace setup, including rename, setup prompt and clipboard fallback,
  staff template proposal, and the approval and rejection controls. The
  account frame has logical layout and localized sign-out and account-menu copy.
- Root workspace, route loading, boot, unavailable-route, and staff-access
  messages defined in `main.tsx` and `routes/route-loading.tsx`.

The English and Hebrew catalogs are in `src/locales/shell`. The two sign-in
frame defaults live in the shared catalog with the shared component in
`ui/sign-in-frame.tsx`. The small shared BadgedButton and Input changes expose opt-in touch sizing
for the entry controls. Both shared changes are included here because
sign-in needs them; subsequent shared work can build on these files.

## Reproduce with synthetic data

Run `pnpm build` against the normal test database configuration, then

```sh
pnpm test:web localization-entry.spec.ts localization-key-entry.spec.ts localization-onboarding.spec.ts
```

The tests use real account and workspace endpoints with fresh cloned
Postgres databases. The Microsoft test provider produces a real callback
failure for an unverified synthetic email. The invitation is for a viewer
of **דנה Levi · Acme Q4**. Both the organization and workspace use that
stored name. The tests exercise the same invitation in English and Hebrew
with a different signed-in address and then the invited address. They
verify the workspace ID and viewer role after accepting. The hosted test
creates a workspace, renames it to the same mixed name, checks the prompt
contains its actual workspace ID, and opens and closes the account menu.

For manual inspection, enable `retainer:preview:he` in session storage before
navigation and reload. Signed-out pages use the browser language. Signed-in
people can change the language in Your account. Key-mode users can change
it in the account menu. Follow the same invitation link in each language.
The tests capture the actual flow on desktop and at 320 CSS pixels, including
the sign-in callback error, the populated invitation, wrong-account and
no-access screens, the invalid key and the open setup menu. Captures go
under `packages/server/test-results/localization-*`. The PR contains the
PNG evidence. The test scenarios check document direction, full accessible
names (including isolates), keyboard acceptance, touch and focus, and page
overflow.

## States and errors

The entry screens use the same account, key and workspace routes and
authorization decisions. UI copy resolves at render time. Provider callback
codes retain the existing account-linking, verification and recovery guidance.
An unknown/revoked key maps to the existing 401 result. Invitation lookup and
acceptance translate unavailable links, wrong-address access and organization
quota codes. Workspace creation and schema decisions with an uncertain result
direct the person to check the current state before another write. The
preview-off path retains the existing raw error detail.

Stored workspace, people, organization and template labels, identifiers,
and the setup prompt are preserved. The prompt is explicitly LTR. There
are no date, time, money or regional-format changes in this flow.

## Remaining work and ownership

All unexplained English product copy is release-blocking under §6. These are
the remaining shell flows and dependencies for this staged migration.

| Owner | Remaining surfaces or dependencies |
| --- | --- |
| Shell | Your account (passkeys, active CLI windows, connected apps, access and sign-out everywhere); organization/workspace settings, members, invitations management, keys, WhatsApp, memory, connections, time zone, simple sidebar and platform directory; OAuth consent and CLI approval; command palette, developer controls, shared route-state strings and Briefing. The language control from the foundation is already localized. |
| Shared | Navigation shell, account and workspace menus, view labels, mobile drawer, breadcrumbs, Notice dismissal and maintenance banner. The view-level hint in the root currently names the still-English menu controls so it is actionable. The shared owner should update those corresponding message translations when the navigation copy lands. |
| Records | Workspace binding and schema operation descriptions rendered by hosted setup (`routes/schema/change-details.tsx`, `schema-model.ts`), and field type display labels. They remain English pending the records group. Proposal reasons and stored object/field labels remain as entered. |
| Conversations | Public call page content and failures (`routes/voice-agents/public-call.tsx`) remain in that group. The shell localizes the loading fallback, and the existing localization account test verifies the public route uses the browser default. |
| Workflows | Extension callback page and Automations remain owner work. The preview-off legacy Automations language behavior is preserved; its release transition is described in §2. |

The remaining account endpoints and WhatsApp/CLI error mappings are inventoried
in the foundation handoff. The chosen flow uses existing invitation status,
quota details, and provider error codes. No new API contract is required.

## Verification

- `pnpm --filter @retainer/web i18n:extract`, `i18n:check` and `i18n:lint`.
  The shared duplicate-ID check stays in place; the previously covered
  recording and language files remain covered.
- `pnpm --filter @retainer/web typecheck`, `pnpm --filter @retainer/web test`,
  `pnpm --filter @retainer/server typecheck`, `pnpm lint` and `pnpm build`.
- Real-Postgres regression browser files in addition to the new entry cases:
  `localization-account.spec.ts`, `localization-recordings.spec.ts`,
  `accounts.spec.ts`, `microsoft.spec.ts`, `hosted-onboarding.spec.ts`,
  `sessions.spec.ts`, `route-loading.spec.ts`, `maintenance.spec.ts`,
  `platform-admin.spec.ts` and `automations-list.spec.ts`.
  The combined run passed 48 tests. This includes the unmodified legacy
  Automations simple and advanced screens and the signed-in public call
  browser-language check. The PR records the final head's check results.
