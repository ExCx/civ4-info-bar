# Frontend (Phase 2)

Exact canvas: **1720 × 210** for an OBS Browser Source.

| Route | File | State |
| --- | --- | --- |
| `/overlay` | `overlay/` | 1720×210 Left Anchor (identity, 8 civics, religion, goal); right-stage slides are Phase 3 |
| `/control` | `control/` | Complete dark-mode operator dashboard |

## `/overlay`

**Zone 1 — Left Anchor (540 × 210), persistent, full height**

- **Identity strip (full width):** 58×58 leader portrait from the asset pipeline
  (civ-color border), leader + civ name, trait chips, a `Difficulty | Speed | Map`
  line. The era name sits in the top-right corner of the left panel.
- **Civics & religion (540 × 66):** dynamic 2×4 grid covering AND2's eight
  civic categories with their icons, plus the state religion icon carrying
  `H` (holy city), `S` (shrine) and `AP` (Apostolic Palace resident) badges.
  The whole panel pulses red in anarchy and glows gold during a Golden Age.
- **Strategic goal (540 × 74):** gold accent bar, `primaryPlan` (2 lines) and
  `shortTermCheck`, written live from `/control`.

**Zone 2 — Right Stage (1760 × 284):** shell only for now (3px progress track,
slide dots, label). The six slides, rotation and war-mode weighting are Phase 3.

**Zone 3 — Bottom Chyron (1720 × 26):** scrolls manual chyron headlines from
`/control` (highlighted gold) or falls back to `chronicle` events. Speed is
computed from content width to stay at ~50 px/sec (45–55 target). Chronicle
generation itself is Phase 4.

## `/control`

- Strategic goal editors (600-char counters), **Save** / **Revert**,
  `Ctrl+Enter` to save and `Esc` to revert, with unsaved-change tracking.
- Pinned slide segmented control (Auto, 1–6) and a pause-rotation switch —
  both auto-save.
- Manual chyron list: add (≤12 items, 280 chars each), remove, auto-save.
- Live game facts (leader, turn/year, civics, state religion, Golden Age),
  watcher/asset status pills and overlay client count.
- Everything posts to `POST /api/goals`; the server validates, writes
  `goals.json` atomically and rebroadcasts to every overlay instantly.

## Rules honoured

- Only `transform` and `opacity` are animated (GPUs only, 30 FPS friendly);
  the chyron, Golden Age glow and anarchy pulse use compositor-friendly
  keyframes. `prefers-reduced-motion` disables them.
- Minimum font size is 16px; body copy 18px; primary text 20–26px.
- The 1px gold frame is an inset shadow so the canvas stays exactly 1720×210.
- All DOM is written with `textContent`; no `innerHTML` and no inline handlers.
- Reconnects to `ws(s)://<host>/ws` with capped exponential backoff.
