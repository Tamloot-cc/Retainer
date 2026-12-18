# Building with Retainer

Retainer is an agent-first CRM. Its interface is quiet and dense: 13px text,
thin borders, white or black background, one magenta accent.

## Setup

Components are on `window.RetainerUI`. No provider or wrapper is needed. Load
the stylesheet: it sets the Inter font, the background and the text color on
`:root`. Dark mode is the class `dark` on `<html>`.

Icons are Lucide, at `window.RetainerUI.Icons` (`Icons.Search`, `Icons.User`,
`Icons.Plus`, …). Pass them as components where a prop is `icon`
(`NavItem`, `Entry`, `EntityHeader`, `TimelineItem`), and size them 14 or 16
inside buttons and rows.

## Styling your own layout

Use Tailwind utility classes. **Only classes compiled into the stylesheet
exist**; there is no build step, so arbitrary values such as `w-[37rem]` do
nothing. Safe to use:

| Need | Classes |
| --- | --- |
| Layout | `flex`, `grid`, `flex-col`, `items-center`, `justify-between`, `grid-cols-{1,2,3,4,6,12}`, `col-span-*`, with `sm:`, `md:`, `lg:` |
| Spacing | `gap-*`, `p-*`, `px-*`, `py-*`, `m*-*` at 0–6, 8, 10, 12, 16 |
| Size | `w-full`, `h-screen`, `min-h-screen`, `min-w-0`, `max-w-{sm,md,lg,xl,2xl,3xl,4xl,5xl,6xl}`, `w-{32,40,48,56,64,72,80,96}` |
| Text | `text-{xs,sm,base,lg,xl,2xl,3xl}`, `font-{medium,semibold,mono}`, `truncate`, `tabular-nums` |
| Text color | `text-{foreground,muted-foreground,accent,destructive,success,info,warning}` |
| Surfaces | `bg-{background,card,muted,popover,hover,selection,accent,primary}`, `border`, `border-border`, `divide-y`, `divide-border` |
| Shape | `rounded-{sm,md,lg,xl,full}`, `shadow-{xs,sm,md,lg}` |

Never use raw colors (`bg-gray-100`, `#eee`); use the names above, which follow
dark mode. In custom CSS use `var(--background)`, `var(--foreground)`,
`var(--surface)`, `var(--border)`, `var(--accent)`, `var(--primary)`,
`var(--secondary-foreground)`.

## Habits of this design

- Body text is `text-sm`. Page titles are `text-xl font-semibold tracking-tight`.
- One `Button variant="primary"` per view; other actions are `outline` (the
  default) or `ghost`.
- Status is `Badge tone`; a categorical value is `CategoryTag`; a person or
  record is `RecordAvatar` or `IdentityTag`.
- Choose with `SelectMenu` or `Segmented`, not a native `<select>`.
- Open a record from a list in a `Sheet`; make something new in a `Dialog`.

## Where to look

`components/<Name>/README.md` for usage, `components/index.d.ts` for props,
`components/bundle.css` and `tokens.css` for the exact styles.

## Example

```jsx
const { Panel, Stack, Row, Button, Badge, RecordAvatar, Icons } = window.RetainerUI;

<div className="max-w-md">
  <Panel title="Follow-ups">
    <Stack>
      <div className="flex items-center gap-2 text-sm">
        <RecordAvatar id="1" name="Dana Whitfield" object="person" />
        <span className="min-w-0 flex-1 truncate">Send Dana the pricing sheet</span>
        <Badge tone="pending">Due today</Badge>
      </div>
      <Row>
        <Button variant="primary">
          <Icons.Plus size={14} className="mr-1.5" />
          New task
        </Button>
      </Row>
    </Stack>
  </Panel>
</div>
```
