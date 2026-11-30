# Companion Server (Phase 2)

Dependency-free Node.js server: polling file watcher, HTTP routes, a small
RFC 6455 WebSocket hub, the asset-manifest index and the `goals.json` write API.
No `npm install` is required.

```bash
cd server
node index.js                                   # uses .env
node index.js --data-dir ../mocks --port 3400   # test without Civ IV
npm run smoke                                   # automated end-to-end check
```

## Routes

| Route | Purpose |
| --- | --- |
| `/overlay` | 1720×210 OBS Browser Source |
| `/control` | Operator dashboard (goals, pinning, chyron) |
| `/health` | Watcher state, last turn, clients, uptime, asset summary |
| `/api/snapshot` | Latest merged payload (debugging) |
| `/api/assets` | Manifest status: counts, missing, fallbacks |
| `GET /api/goals` | Current goals document + file path + `savedAt` |
| `POST /api/goals` | Validate, normalize, atomically write, broadcast |
| `/assets/*` | Generated `.webp` icons + `asset-manifest.json` |
| `ws://host:port/ws` | Payload broadcaster; sends current state on connect |

### `POST /api/goals`

Body: `{ primaryPlan, shortTermCheck, uiOverrides: { pinnedSlide, pauseRotation }, manualChyron }`

- `primaryPlan` / `shortTermCheck` are stripped of control characters and
  clamped to 600 chars.
- `uiOverrides.pinnedSlide` must be `null` or an integer 1–6.
- `manualChyron` must be an array; blank entries are dropped, max 12 items of
  280 chars.
- Invalid JSON, arrays, oversized bodies (>64 KB) and bad fields return `400`.
- The write is `goals.json.tmp` + `rename`, so the watcher never sees a partial
  document. Every successful save is broadcast before the HTTP response is
  returned, so the overlay updates immediately.

## Payload

```jsonc
{
  "type": "snapshot",
  "snapshot": { /* gamestate.json with asset keys intact */ },
  "goals":    { /* goals.json */ },
  "assets":   { "leader_ataturk": "/assets/leaders/leader_ataturk.webp", "…": "…" },
  "assetFallbacks": { "leader": "/assets/fallbacks/leader.webp", "…": "…" },
  "history":  { "sparklines": {}, "warLedger": [] },   // Phase 4
  "chronicle": [],                                     // Phase 4
  "status": { "lastTurn": 143, "lastWriteAt": "…", "clients": 1, "watcher": "watching" }
}
```

`assets.js` only resolves the keys the current snapshot references (leader,
eight civics, state religion, tech, featured city builds, top units) and falls
back to the category placeholder when a key has no art. The manifest is reloaded
whenever its mtime changes, so a pipeline re-run needs no server restart.

## Watcher

Linux `inotify` is unreliable for Windows writes under `/mnt/c` / `/mnt/d`, so
the watcher `stat`s `gamestate.json` every `WATCH_POLL_INTERVAL_MS` (500ms),
debounces a change by `WATCH_DEBOUNCE_MS` (200ms), and retries reads until a
complete, valid `meta` + `identity` document is available. Invalid or partial
files are never broadcast. Content-identical rewrites are deduplicated.

## Smoke test

`npm run smoke` spawns the server on a free port against a temp copy of
`mocks/`, then asserts: accented names survive, a rewritten turn rebroadcasts,
`/overlay` and `/control` resolve every asset they reference, manifest URLs
serve `image/webp`, and the goals API round-trips — including four `400`
rejections, atomic write, and a broadcast after save.
