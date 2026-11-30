# Companion Server (Phase 1)

Dependency-free Node.js server: polling file watcher, HTTP routes and a small
RFC 6455 WebSocket hub. No `npm install` is required.

```bash
cd server
node index.js                                   # uses .env
node index.js --data-dir ../mocks --port 3400   # test without Civ IV
npm run smoke                                   # automated end-to-end check
```

## Routes

| Route | Purpose |
| --- | --- |
| `/overlay` | 2400x320 OBS Browser Source |
| `/control` | Phase 1 health/payload placeholder |
| `/health` | Watcher state, last turn, client count, uptime |
| `/api/snapshot` | Latest merged payload (debugging) |
| `/assets/*` | Static assets (pipeline lands in Phase 2) |
| `ws://host:port/ws` | Snapshot broadcaster; sends current state on connect |

## Watcher

Linux `inotify` is unreliable for Windows writes under `/mnt/c` / `/mnt/d`, so
the watcher `stat`s `gamestate.json` every `WATCH_POLL_INTERVAL_MS` (500ms),
debounces a change by `WATCH_DEBOUNCE_MS` (200ms), and retries reads until a
complete, valid JSON document is available. Invalid or partial files are never
broadcast. Content-identical rewrites are deduplicated.

Phase 1 payload: `snapshot` (`meta` + `identity`), `goals` (if `goals.json`
exists), and empty `history` / `chronicle` placeholders for later phases.
