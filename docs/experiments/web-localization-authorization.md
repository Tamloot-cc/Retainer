# Web localization handoff — authorization and CLI approvals

Fourth shell flow following [Settings](web-localization-settings.md), [Your account](web-localization-account.md) and the [localization spec](../specs/web-localization.md#6-hand-off-a-migrated-area). The same build retains the temporary per-tab preview switch, off by default. Authorization continues to use signed OAuth query parameters, server permission and scope checks, workspace and installation IDs, grant generation and passkey verification. A submission lock also protects the English path during navigation.

## Group and routes

Shell owns `accounts/oauth.tsx`, `accounts/cli-approval.tsx`, `accounts/approval-card.tsx` and `accounts/authorization-errors.tsx`. The existing `AccountFrame`, `NeedWorkspace`, localized role and scope helpers, and shared Cancel descriptor are reused. The routes are `/app/oauth/sign-in`, `/app/oauth/consent` and `/app/cli/approve/<id>`.

The consent flow distinguishes an MCP person connection (including a workspace-pinned or setup-prompt client), native recorder consent, reviewed workspace installation OAuth, and Retainer CLI connection. The CLI decision page distinguishes time-limited and unattended elevation, exact action approval, denied/approved/used/ended/expired states, passkey requirements and history.

## Reproduce with synthetic data

Build the web app, create an isolated Compose Postgres project and run the existing per-test fixture. The local regression run uses port 55475:

```sh
pnpm build
DATABASE_URL=postgres://retainer:retainer@localhost:55475/retainer pnpm test:web localization-authorization.spec.ts
```

The browser tests sign in as **דנה Levi · Acme Q4**, create **Studio ירושלים · Q4** and a second workspace, install the reviewed synthetic workspace app and use the real OAuth authorization endpoints. The English and Hebrew preference is saved through the real selector in Your account, then the browser returns to consent or the same CLI request. These standalone routes use document navigation. Unit tests activate the locale on the same mounted consent and decision form, checking exact labels, selection, opt-in state and translated recovery. Both desktop (1440px) and touch phone (320px) use the real Postgres fixtures. The only external callback endpoints are stubbed. CLI decisions are committed through the genuine server routes, including a Chromium virtual authenticator.

Screenshots are written to `packages/server/test-results/localization-authorization-*` and published with the PR. They contain synthetic names, CLI operations and addresses. No credentials, real authorization codes, passkey assertions or token values are captured.

## States and data

- The personal connection shows the app and person identity, workspace role, stored workspace and organization names, scope descriptions, exact return host, optional automation decisions and recorder LinkedIn opt-in. Changing workspace clears both independent opt-ins. The picker keeps its raw ID, the recorder preserves the schedule and LinkedIn flags, and the signed query goes to the server unchanged. A pinned inaccessible workspace and no-workspace onboarding retain the original branches.
- Reviewed installation consent shows only admin workspaces, the approved actor and requested scope, empty/loading installations, non-admin notice and mismatched permissions. It sends the selected installation ID and generation unchanged. Workspace credentials survive the installer's departure. An installation with insufficient scopes cannot be approved.
- CLI connection shows the decoded device name, signed-in person, ordinary workspace access, separate approval requirements and the exact terminal command. CLI approval translates each known action operation, including its technical ID, effects and existing role/access enum. Durations use plural rules, named date components and regional clock formatting. Terminal commands, machine names and reasons retain their values; names and technical fragments are direction-isolated.
- Error handling keeps stable API codes for expired/invalid authorization, wrong workspace, stale installation, quota, access and passkey/approval failures. Failed background reads keep the visible draft for transient errors while approval is disabled; access failures clear stale query data. Retry reads rather than writes, then restore focus around the recovered consent. In preview, an uncertain consent response locks submission and guides the person to the Connected Apps, Extensions or terminal state. An uncertain CLI decision likewise disables both actions until a fresh status read succeeds. The browser tests deliberately lose a real consent and a real denial response, check the committed database rows, and recover without duplicate writes. Diagnostics show only numeric HTTP status on request.
- Existing native radio/checkbox/select controls and their accessible names stay intact. RTL mirrors the consent arrow and list indentation, preserves the order of decisions and uses larger preview touch targets for checkboxes, select inputs, disclosure and recovery actions. Write results and errors receive appropriate focus and the original live notices. Preview-off preserves the legacy copy and raw error details; successful navigation retains the existing busy state.

## Remaining English and owner/API gaps

| Owner | Gap and release status |
| --- | --- |
| Shell / CLI API | `GET /account/cli/approvals/:id` returns history records with `kind`, `detail`, and `undo` already rendered and stored as English strings in `cli_notices` (e.g. `Archived job plan`, `Archived the finished example plan.`, `This can't be undone.`). Existing strings are historical data shared with email. Localize the history heading, empty state, date and action link now. To localize the generated event descriptions, the API needs a stable event type and structured original arguments/undo kind, with a defined compatibility strategy for historical rows. This remains a release blocker for generated history copy. Never infer the event type by parsing English. |
| Shell / account API | OAuth installation/client read and consent failures can return a generic forbidden or invalid request without an access/field reason. CLI verification may return generic forbidden for a credential mismatch or failed proof; the UI asks the person to check access or the request before making another decision. More specific stable error codes would improve recovery. No provider message is parsed. |
| CLI and email (out of scope) | The CLI's local OAuth callback completion page lives in `packages/cli/src/login-page.ts`; the CLI's terminal and approval emails are also outside `packages/web`. |
| Workflows | The provider connection callback and Extensions credential management belong to the workflows group. The app consent page links to the existing owner screen when installation recovery needs it. |
| Shell | Platform directory, Briefing, command palette, developer and remaining shell navigation follow in subsequent flows. |

The preview gate remains a release blocker until all groups integrate and the spec's complete release review is finished.

## Verification

The final source revision `5ee21ef6` passed all local checks after Claude review and simplification.

- Two extractions produced identical catalogs, with strict compile, missing Hebrew, duplicate-ID and additive AST coverage checks passing (`i18n:lint` includes 15 tooling tests).
- All 839 web unit tests in 105 files, repository typecheck, lint and production build passed.
- All 30 focused real-Postgres Playwright cases passed, including six new authorization cases at both viewport sizes, existing preview-off OAuth, recorder and CLI tests and account, Settings and entry regressions. All 36 screenshots are captured from this revision. The initial browser assertions incorrectly treated the recorder grant reference as a workspace ID and expected the preview account's connection list to use rows. They now check the grant reference's actual workspace and permissions and the exact isolated disconnect accessible name.
- Local Claude review identified a retry lock on failed sign-out. Unlike consent, a sign-out cannot duplicate a grant. The fix preserves retryable sign-out and includes a unit regression. Claude `/simplify` consolidated duplicated guards, read error elements, role/access helpers, focus recovery and date options. Its changes were kept and the tests rerun.

The first remote Claude review found the related case where a failed CLI consent prevented account switching. Consent and sign-out failures now have independent state. A sign-out failure after uncertain consent preserves the original lock and recovery guidance. The regression unit test checks both failures, and the desktop and phone fixtures reject consent as unauthorized, sign out through the real account API, preserve the signed query, sign in again and complete the original flow. Both cases passed again, with two additional screenshots. Catalog extraction/check/lint, 12 focused unit tests, web production build, server typecheck and affected lint passed after the fix.

The PR records the final current-head CI and hosted deployment results.
