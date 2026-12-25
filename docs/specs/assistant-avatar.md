# The animated mark: loading indicator and assistant avatar: spec

Status: **implemented** November 7, 2026 as `LogoMark` in
`packages/web/src/ui/logo-mark.tsx`. It is the loading indicator and, since
agent PR 3 (2026-11-26), the assistant's avatar in the chat
(`packages/web/src/routes/agent/`, FRONTEND.md 5.10). Open questions are in
section 7.

The moods and colors were worked out in a standalone page,
[`assistant-avatar-playground.html`](../research/assistant-avatar-playground.html).
Open it in a browser to try each mood, the chat timing and the light-mode
options that were set aside. It is a design tool, not the shipped code.

## 1. Why

The web app needs two things that move: a loading indicator, and an avatar
for the agent chat that shows what the assistant is doing. Both can be the
Retainer mark.

The mark already tells the product's story. The ring is the memory, the
square is the thing being kept, and the gap is the way in. Each state is a
motion of those two parts, so the avatar has no face. An earlier try gave the
ring eyes, using the open-bot-avatar renderer. Without eyes that renderer has
only tilt and squash left, which on a thin ring reads as a wobble.

## 2. Color

The shared palette in `packages/web/src/palette.css` sets the ring to pink
`#FF35BB` in both themes. Leaf uses the green square `#3BA820` on white
`#FFFFFF`. Dark Base uses the green square `#5CFF39` on black `#000000`.

The transparent workspace mark and animated mark follow the workspace theme.
The animated Leaf mark uses a white backing for contrast on tinted surfaces.
Tiles, the MCP icon and the iOS home-screen icon use fixed Dark Base on black.
The standalone logo and web favicon use the Dark Base mark on a transparent background.
Regenerate the assets and the maintenance page palette with
`node scripts/generate-brand-assets.mjs` (requires ImageMagick) after editing
the palette.

## 3. Moods

Every motion runs in the logo's 800 viewBox around the ring's center
(400, 400) or the square's center (613, 177). While the ring turns, the square
turns back by the same amount, so it travels the circle without rotating. In idle
and stopping it turns with the ring instead.

| Mood      | Motion                                                                                 | Cycle |
| --------- | -------------------------------------------------------------------------------------- | ----- |
| idle      | The plain logo at rest, then a small turn (40°) and back, ring and square as one piece | 7 s   |
| listening | The whole mark breathes in, to 106%                                                    | 1.6 s |
| thinking  | The square compresses during a wind-up, then grows as it sweeps counterclockwise      | 1.4 s |
| reading   | The gap scans back and forth, pausing at each end                                      | 2.4 s |
| saving    | The square shrinks into the ring, the ring takes it in, a new one comes out of the gap | 2.2 s |
| working   | One eased turn, then a beat at rest. Also the loading indicator                        | 1.6 s |
| stopping  | The square pulls the ring around with it, then they swing and settle with the square at the bottom | 1 s |
| done      | Plays once: a quick turn and a pop of the square, then idle                            | 0.9 s |
| error     | Plays once: the ring returns to the original pose and shakes with the square | 0.9 s |

Loading uses the original working motion (variant A): a 1.12-second eased
turn followed by a 0.48-second pause, with `cubic-bezier(0.65, 0, 0.35, 1)`.

## 4. Changing mood

Most moods wait for the shown one to finish its cycle. Idle rests most of
its long cycle, so it leaves immediately. Error appears immediately, and Stopping starts and
ends as soon as the cancellation state changes. Both start from the current
pose. Error finishes restoring the original pose before shaking. `moodReducer` holds the rule and
has its own tests. The end of a cycle comes from the mood's main animation
(`animationiteration`, or `animationend` for done and error). A timer of one
cycle plus 250 ms finishes it when no animation event arrives, for example
when motion is reduced or the tab is hidden.

Done and error return to idle when they end. To play one again, the caller
changes the mood away and back, or remounts the mark.

## 5. Reduced motion

With `prefers-reduced-motion: reduce` nothing animates. Each mood has a still
pose: idle as the plain logo, thinking and working turned a quarter,
reading turned to one end of its scan, saving with the square inside the ring,
stopping with the square at the bottom, and error in coral. A mood changes at once.
Callers say what is happening in words next to the mark, so the pose is never
the only signal.

## 6. Size and use

- The mark fills its box. Without a tile it fills 92% of it; on the tile, 64%.
- The chat avatar is 28 px, the default. Don't go smaller: the square is about
  3.5 px there, and saving, which moves mostly the square, gets hard to read.
- It is decorative unless given a `label`. Next to a status text, leave the
  label out; the text is the accessible name.
- `Loading` (in `ui/index.tsx`) is the page-level loading state: the mark
  working (turn, then pause) at 32 px beside a sentence, inside `role="status"`.
  Startup uses `Splash` at 40 px, with the same animation and phase preserved
  from the HTML splash through React. Lists keep their
  placeholder rows (`EntryLoading`), which show the shape of what is coming.

## 7. Open questions

- Answered 2026-11-26: which agent events set which mood in the chat. The
  first guess held (`avatarMood` in `routes/agent/model.ts`): listening while
  the person types, thinking while the request is out, while the model
  reasons and between a tool's result and the next step, reading for
  Retainer's read tools and web search, saving for writes, working while the
  answer streams (and while a turn from an earlier visit runs), and stopping
  while a cancellation settles. A completed turn shows done, and a failed
  turn shows error. A settled cancellation returns the mark to idle. The
  mark appears beside the latest answer or next to the status when there is
  no answer yet.
- Whether the web favicon should follow the browser's light and dark themes.
