# /design-sync notes

- Retainer is an app, not a component library. `.design-sync/build.mjs` makes
  the package the converter reads (`.design-sync/pkg/dist`): it re-exports the
  chosen pieces of `packages/web/src/ui`, emits their types, writes one doc per
  component and compiles the app's stylesheet. Add or drop a component in its
  `COMPONENTS` list. App source is never changed.
- Left out on purpose (tied to app data or routing): shell, data grid, board,
  calendar, diagram, review queue, feed, mapping, drag, steps and the router
  links. The user picked "reusable pieces" on the first sync.
- Preview scope: the user picked about 25 core components with authored
  previews; the rest ship the floor card.
- Run from the repo root:
  `node .design-sync/build.mjs`, then the driver with
  `--node-modules packages/web/node_modules --entry .design-sync/pkg/dist/index.js`.
- Render check: install the Playwright version the repo pins into `.ds-sync`
  (`npm i playwright@<version of @playwright/test>`), so the cached Chromium
  is used.
- Previews of menus and pickers without an `open` prop click their trigger in a
  `useEffect`. Overlays use `cardMode: single` in `config.json`.
- A preview for a subcomponent gets no card of its own: the command palette's
  preview is `Command.tsx`, not `CommandDialog.tsx`.
- Designs only get compiled Tailwind classes. The safelist is in
  `.design-sync/pkg/styles.css`; keep the table in `conventions.md` in step.
- Icons are a hand-picked list in `build.mjs`, exported as `Icons`.

## Re-sync risks

- The component and icon lists in `build.mjs` don't grow with the app.
- A renamed or removed export in `src/ui` fails the type step of the build.
- Previews pass hand-written props and can drift from the components.
- Interactive states (hover, drag) are not captured.

## For the next run

- On a fresh clone run `pnpm install && pnpm build` first: the type step reads
  the built workspace packages.
- After editing anything here, run
  `pnpm exec biome format --write .design-sync` before the driver. CI lints
  these files, and formatting afterwards clears preview grades.
- Publishing means reading every file first (about 1.5M tokens for the whole
  system). The first sync split the reading across six subagents.
- First sync: 2026-12-17, 90 components, 40 with authored previews, no render
  warnings. The local `.review.html` step was skipped.
