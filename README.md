# Civ IV (A New Dawn) Twitch Info Bar

Implementation status: **Phase 1 only** (see `AGENTS.md` for the full roadmap).

- `exporter/` — Python 2.4 BUG Mod plugin (`meta` + `identity`), generated
  config, `deploy.py`, and `verify.py`.
- `server/` — polling watcher + zero-dependency WebSocket broadcaster, static
  routes for `/overlay` and `/control`, `/health`, `/api/snapshot`.
- `frontend/` — barebones 2400x320 overlay laid out to the final dimensions;
  Civics/Goal and all six slides are Phase 2/3 placeholders.
- `mocks/` — realistic Phase 1 snapshot (accented leader name) plus forward-
  looking `events.json` / `goals.json`.

## Quick verification (no Civ IV needed)

```bash
python3 exporter/verify.py
python3 exporter/deploy.py --dry-run
cd server && npm run smoke
```

To see it live against the mock:

```bash
cd server && node index.js --data-dir ../mocks --host 127.0.0.1 --port 3400
# open http://localhost:3400/overlay
```

Deployment into the live AND2 mod is a separate, explicit step:
`python3 exporter/deploy.py` (it only patches BUG's registry line and copies
new files; see `exporter/README.md`).
