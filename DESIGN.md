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

- Use links to navigate and buttons to act.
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
- Keep actions in a stable order and position as their state changes.
  Show progress on the action itself and prevent duplicate submissions.
- Hide actions the user lacks permission to perform. For a temporarily
  unavailable action, explain what would make it available.
- Keep each group on one line when it fits. Adapt to the available space
  in the page, panel or dialog. If essential actions still won't fit,
  stack them deliberately at full width. Preserve readable labels and
  touch targets of at least 44 × 44 CSS pixels on touch devices.

## Keyboard navigation and shortcuts

- Make every action reachable by keyboard. Keep focus visible and move
  through controls in reading order. If a focused item disappears, move
  focus to the next relevant item.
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
  Keep the same reference reachable by touch.
- Scope shortcuts to the active screen, dialog or editor. Pause single-key
  commands while typing. Respect text composition, native controls, browser
  shortcuts and assistive technology.
- Use the same validation, permissions and confirmations as the visible
  action. Avoid shortcuts that directly delete, grant access or start work
  with external consequences.

## Empty, loading and error states

- Distinguish an empty workspace, no matches and a completed queue.
  Offer a first step, a way to change the search or a simple all-clear.
- Show progress where content will appear. Only declare a list empty
  when every source that can contribute items has loaded successfully.
- If part of a page fails, keep the working sections usable. Never silently
  broaden a search or switch views when a filter fails to load.
- Keep existing content visible while refreshing the same view. If the
  refresh fails, identify what may be out of date.
- Explain what failed and how to recover where the problem occurred.
  Keep drafts and filters intact. Give one recovery action for failures
  the user experiences as one problem. Offer retry only when it's safe.

## Undo and destructive actions

- Prefer undo for reversible changes. Separate destructive actions from
  routine ones and label the consequence in words.
- Before an irreversible action, name the target, scope and effect.
  Use the action itself as the confirmation label.

## Right-to-left and mixed-language content

- Follow the interface direction for layout and the content direction
  for user-written text. Mirror directional controls with navigation.
- Keep names, dates, addresses and identifiers readable in mixed text.
  Preserve their order when displayed or copied.
