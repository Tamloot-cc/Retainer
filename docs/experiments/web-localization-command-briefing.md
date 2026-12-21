# Command palette and agent briefing localization

Group: shell, with the command dialog's shared component. The temporary preview gate remains on a per-tab basis.

## Reproduce

1. Run the built app with a synthetic workspace and enable `retainer:preview:he` in session storage before opening it.
2. Choose English or Hebrew using the account or API-key language selector.
3. Use the search button or Control/Command+K. Search for a mixed-script record such as **דנה Levi · Acme Q4**, open it, revisit it in recent commands, or search for an absent value. In the Agent view, open Agent briefing.
4. Inspect the section navigation, connection instructions, memory, schema and missing descriptions, tool and guide disclosures.

The command palette changes product copy, its group headings, search actions, accessible dialog/input names and read error recovery. Search result IDs and stored labels remain the same. The briefing uses stable section IDs, translates its presentation and preserves actual agent instructions, schema values, descriptions and tool contracts.

## Verification

The Playwright tests in `packages/server/e2e/localization-command-briefing.spec.ts` exercise the same seeded mixed-script record and briefing in both languages at 1440 and 320 CSS pixels, including translated read failures and retry, exact accessible names, direction and an expanded disclosure surviving the language switch. The existing command and agent-view tests cover legacy English, keyboard commands, read-only permissions, navigation and search result races.

The UI retains shared navigation and View-control labels until the shared shell migration. Record creation and record detail are owned by the records group. Shared actor badges and technical value components require the relevant shared/provenance migrations, while the actual instructions and tool descriptions are agent content and stay verbatim.
