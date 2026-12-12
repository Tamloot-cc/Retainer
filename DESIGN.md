# Design principles

- Design each screen around the user's main task.
- Make status, exceptions and next actions easy to scan.
- Show each piece of information once, where it informs a decision.
- Keep essential details visible and reveal secondary details on demand.
- Show one context at a time. Make switching explicit and clear stale results.
- Make it clear where users are and how to return.
- Label actions with their target and consequence.
- Combine redundant steps. Keep independent decisions separate.

## Buttons and actions

- Group actions by decision. Give each group at most one primary action.
  Keep independent decisions in separate groups.
- Lead with a verb. Aim for one to three words. Let the surrounding text
  name the target when it's unambiguous. Keep consent, destructive effects
  and other important consequences explicit.
- Keep frequent actions visible. As space gets tight, shorten labels first,
  use recognizable icons next, then move less frequent actions into a menu.
- Pair icons with short labels for prominent or unfamiliar actions. Use an
  icon alone only when its meaning is clear on touch screens. Use the same
  icon for the same action throughout the app.
- Give every icon-only button an accessible name and a tooltip on hover and
  keyboard focus. Use tooltips for extra context or shortcuts. Keep essential
  instructions and consequences visible.
- Put actions below explanatory text. Reserve inline actions for short
  headings, individual values and list items. Allow 12–16 px between text
  and its action group and 8 px between buttons.
- Keep each group on one line when it fits. Adapt to the available space
  in the page, panel or dialog. If essential actions still won't fit,
  stack them deliberately at full width. Preserve readable labels and
  comfortable touch targets.

## Keyboard shortcuts

- Give frequent actions familiar shortcuts. Use the same keys for the same
  intent across screens. Keep every action available by mouse and touch.
- Use ⌘/Ctrl+Enter to submit multiline input. Enter adds a line in forms.
  In chat, Enter also sends and Shift+Enter adds a line. Use ⌘/Ctrl+S
  to save in an active editor with an explicit Save action.
- Let Escape dismiss the innermost menu, dialog or edit first. Return
  focus to the control that opened it and respect unsaved changes.
- Show shortcuts beside menu items and in tooltips on hover and keyboard
  focus. Show the action and keys for an icon, or just the keys when the
  button already names the action. Use the platform's key labels.
- Let ? open the searchable shortcuts dialog. Show the current screen's
  shortcuts alongside workspace shortcuts. Only advertise available actions.
- Scope shortcuts to the active screen, dialog or editor. Pause single-key
  commands while typing. Respect text composition, native controls, browser
  shortcuts and assistive technology.
- Use the same validation, permissions and confirmations as the visible
  action. Avoid shortcuts that directly delete, grant access or start work
  with external consequences.

### Web app shortcuts

- Record tables use C to open creation, J/K to move, Enter to open the
  focused record, X to toggle its selection and / to focus view search.
  Creation and selection follow write permissions. J/K and X apply to
  ungrouped tables. Activity supports / and J/K plus Enter through its
  existing search and card titles.
- The workspace Calendar uses T for Today, J/K for the next/previous
  period and D/W/M for Day, Week and Month. Agenda uses the view menu and
  moves by week. Record calendars keep their date and scheduling controls.
- The account menu opens the shortcut reference on touch. In a modal,
  picker or menu, use that layer's hints and controls. The account menu
  supports ? and the view and theme keys. A record side sheet shows its
  own shortcuts.
- In chat, the mention or skill picker handles Enter before the composer.
  In WhatsApp, the send chord belongs to the reply field and follows the
  same consent, delivery and retry checks as Send. Consent, publishing,
  access changes and other consequential actions use their visible
  controls. Inline field edits and comment edits keep their existing
  Cmd/Ctrl+Enter binding alongside Cmd/Ctrl+S when they show Save.

## Open questions

### Empty, loading and error states

### Keyboard navigation and focus

### Mobile layouts and touch targets

### Right-to-left and mixed-language content

### Undo and destructive actions
