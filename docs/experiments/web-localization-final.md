# Web localization release handoff

This completes the remaining source groups in the [web localization spec](../specs/web-localization.md). It follows the foundation and shell handoffs and removes the temporary language preview. The signed-in person selects English or Hebrew in Your account, and key-mode users use the account menu. Signed-out and public call pages use the browser language. Automations follows the same interface preference at every View level.

## Source groups and evidence

- [Records, fields, provenance, schema and review](web-localization-records.md), including record edits, creation, history, facts, merging and review decisions.
- Views, calendar and dashboards, including filters, sorting, grouping, layout, calendar dates and navigation, dashboard rendering and build review. Saved view names, record values and dashboard content remain stored as authored.
- Automations, Jobs and Extensions, including legacy Simple and Advanced language selection, plan and job states, schedule descriptions, draft publication, extension setup, permissions and run feedback.
- Conversations, including Activity, chat, events, recording details, transcription, participant and WhatsApp interactions, voice agent configuration and public calls. Agent-generated messages, transcripts, caller content, provider output and persisted technical trace reasons retain their original text. Current product status and recovery guidance are localized.
- Shared UI, including date and relative time, selectors, record tables, field button names, review components, hints, dialogs, empty and failed reads and pagination. Tables use logical sticky edges and resizing responds to reading direction. Info hints have a named native button with a touch target.

The Playwright cases `localization-records.spec.ts`, `localization-conversations.spec.ts`, `localization-views-workflows.spec.ts`, `localization-job-draft.spec.ts` and earlier `localization-*.spec.ts` use normal test fixtures and synthetic records. They exercise the real language selector, mixed stored names such as **דנה Levi · Acme Q4**, application routes, forms and accessible names on desktop and at 320 CSS pixels. The captures are attached to the final PR, outside Git history.

## Release inventory

Every production source file belongs to a catalog group. The inventory below comes from `productionFiles()` and `groupFor()` in `packages/web/scripts/catalog-groups.mjs`. The JSX lint checks every production TSX file in those groups. The extractor inspects the TS and TSX sources, including message descriptors in helpers.

| Catalog owner | Production sources | TSX lint coverage |
| --- | ---: | ---: |
| Shell | 33 | 27 |
| Records | 53 | 45 |
| Views | 39 | 25 |
| Workflows | 50 | 41 |
| Conversations | 43 | 27 |
| Shared | 61 | 41 |
| Total | 279 | 206 |

Product-owned labels, actions, controls, errors and recovery guidance are translated in their respective groups. Entries deliberately retained in their original language include stored record, object, field and view labels, prompts, generated dashboards and agent output, transcripts, technical identifiers, provider diagnostics and historical notice text. These remain data. The corresponding owner is responsible for any new product message introduced in that area and the same extraction, lint and browser recipe applies. No route has a temporary localization owner or a preview dependency.

## Structured data and compatibility

`GET /account/cli/approvals/:id` returns nullable `presentation` for unattended CLI history entries. New events record stable types, original arguments and an undo kind (including the exact executable command when applicable) in the same transaction as the action. The original `kind`, `detail`, and `undo` text is still used by the email digest. Existing history and unknown future event types remain readable using that stored original text. No text is parsed to reconstruct identifiers or event types. Schema-failure history directs the reader to the schema result. The additive database migration keeps the old authorized notice function available during a rolling deployment alongside the new structured writer.

WhatsApp reply eligibility exposes a stable reason code alongside its original diagnostic message. Recording notes settings expose problematic event type IDs and their stored labels, including a null label where a type no longer exists. The UI translates the corrective guidance based on these structured fields. Historical API messages, provider and extension output are retained as data with localized summaries and safe technical detail. No change to the underlying access checks, identifiers, write rules or stored labels is needed to present this information.

## Bundle and release checks

The full-production JSX lint covers every group. Both catalog languages are checked for synchronization, missing translations, strict compilation and conflicting IDs. The English catalog is available on startup; Hebrew is downloaded together by language when needed. Account preferences are saved only after the necessary catalog has loaded. If a persisted preference cannot load its catalog, the app remains usable in an available language and shows recovery guidance. The preference is preserved for a future successful load.

Run from the repo root with an isolated real Postgres database:

```sh
pnpm build
pnpm --filter @retainer/web i18n:extract
pnpm --filter @retainer/web i18n:check
pnpm --filter @retainer/web i18n:lint
pnpm typecheck
pnpm lint
pnpm --filter @retainer/web test
pnpm test:web
```

The full-catalog measurement uses the same initial static-import traversal and compression method as the [foundation comparison](web-localization-foundation.md#initial-compressed-javascript). The Hebrew catalog is a single additional language chunk, so an English interface does not download it. The browser suite checks the download on the first language selection and the mounted shell on switching back.

| Screen | English Brotli | Hebrew Brotli | English gzip | Hebrew gzip |
| --- | ---: | ---: | ---: | ---: |
| Signed-in Activity | 404,825 | 466,017 | 484,921 | 559,412 |
| Simple Home (Review) | 468,966 | 530,158 | 555,410 | 629,901 |
| Public call | 388,603 | 449,795 | 467,094 | 541,585 |

The on-demand Hebrew chunk saves about 61 KB Brotli (74 KB gzip) on the initial English paths. The release browser suite covers 325 distinct cases across 79 files. The complete suite and subsequent targeted reruns exercise the same real Postgres fixture and production build, with fresh databases and one or two workers per group. The final PR records the exact tested revision, test results, local and remote review findings, screenshots and deployment evidence.

During the full repository test run, clock skew between the app and Postgres exposed customer-message dispatch and send checks comparing database-written due times with the application clock. The shared database clock now determines message eligibility, with a real Postgres regression test for application clock skew. The weekly missed-tick fixture selects a previous weekday to avoid its delivery-jitter window, and the transcription fixture compares database timestamps with the database clock.
