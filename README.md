# Civ IV (A New Dawn) Twitch Info Bar

Broadcast-quality 1720×210 browser overlay for Twitch streams of
**Civilization IV: Rise of Mankind — A New Dawn (AND2)**, driven 100% by an
in-game Python plugin plus a manual operator dashboard.

Implementation status: **Phases 1–5 complete** — exporter, companion server, six rotating slides, top chyron, history/war room and stream hardening. Ongoing work is fixes and polish; see `AGENTS.md`.

| Folder | Contents |
| --- | --- |
| `exporter/` | Python 2.4 BUG Mod plugin (`meta`, `identity`, `civics`, `religion`, `economy.goldenAge`), `deploy.py`, `verify.py` |
| `tools/` | `.fpk` / XML / `.dds` → `.webp` pipeline (sharp, custom DDS decoder), `verify.js` |
| `server/` | Polling watcher, WebSocket broadcaster, asset index, `/api/goals` write API |
| `frontend/` | `overlay/` (1720×210 OBS source) and `control/` (operator dashboard) |
| `mocks/` | Turn 0, Anarchy, Late-Game + default Turn 143 snapshots (all Phase 3 fields) |

## Quick verification (no Civ IV needed)

```bash
python3 exporter/verify.py          # Python 2.4 syntax audit + mock-GC collectors
cd tools && node verify.js --live   # DDS/FPK/XML fixtures + generated manifest
cd server && npm run smoke          # server + watcher + WebSocket + goals API
```

To see it live against the mock:

```bash
cd server && node index.js --data-dir ../mocks --host 127.0.0.1 --port 3400
# overlay: http://localhost:3400/overlay
# control: http://localhost:3400/control
```

## One-time setup

```bash
cp .env.example .env                  # or edit .env: AND2_MOD_DIR, CIV4_INSTALL_ROOT, LIVE_DATA_DIR
cd tools && npm install && node build-assets.js   # ~35s, 1175 icons -> frontend/assets
```

Generated art is gitignored; rebuild it whenever the mod's art changes.

## Going live

1. `python3 exporter/deploy.py` — copies the plugin, renders the Windows bridge
   path and registers it with BUG (only BUG's `init.xml` is touched).
2. Restart Civ IV (or load a save) so the plugin loads.
3. Start the companion server: `cd server && node index.js`.
4. Add `http://localhost:3400/overlay` as an OBS Browser Source (1720×210).
5. Keep `http://localhost:3400/control` open to set strategic goals, pin slides
   and push chyron headlines.
   To use it from another device on your network, see "LAN access" in `AGENTS.md`;
   `./start.sh` then prints the LAN URL.

Paths are never hardcoded: the exporter, pipeline and server all read `.env`.
