# Frontend (Phase 1)

- `/overlay` — barebones 2400x320 OBS Browser Source. Left Anchor (640x284),
  Right Stage (1760x284) and Bottom Chyron (2400x36) are laid out to the final
  dimensions; only `meta` and `identity` are populated.
- `/control` — placeholder page with live server health and the latest payload.
  The real dashboard is Phase 2.

The overlay connects to `ws(s)://<host>/ws`, reconnects with capped exponential
backoff, and renders via `textContent` only. All motion is `transform`/`opacity`.
