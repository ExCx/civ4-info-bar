# Mocks (Phase 2)

`gamestate.json` is the default Turn 143 snapshot (all Phase 3 fields populated:
economy, tech, diplomacy, demographics, cities, GP & wonders, military).
`gamestate.turn0.json`, `gamestate.anarchy.json` and `gamestate.lategame.json`
exercise the Turn 0 (pre-settlement), Anarchy and Late-Game (war, renaissance)
variants. All use an accented leader name for UTF-8 coverage.

`goals.json` is a sample strategic goal with pinning/pause overrides and two
manual chyron headlines. `events.json` is a sample chronicle + combat-delta batch; the companion
server ingests it through its own events watcher.

## Verify the pipeline without Civ IV

```bash
# 1. Exporter syntax / serializer / collector verification (WSL Python 3):
python3 exporter/verify.py

# 2. Deploy dry-run against the paths in .env (no writes):
python3 exporter/deploy.py --dry-run

# 3. Asset pipeline (synthetic fixtures, then live manifest):
cd tools && node verify.js --live

# 4. Run the server against the mock snapshot:
cd server && node index.js --data-dir ../mocks --host 127.0.0.1 --port 3400

# 5. Open http://localhost:3400/overlay and http://localhost:3400/control

# 6. Automated end-to-end smoke test (spawns the server itself):
cd server && npm run smoke
```

To simulate a turn boundary, copy `gamestate.json` into a temporary directory,
change `meta.turn` and write it back; the polling watcher debounces and
broadcasts the new snapshot to every `/ws` client.

To exercise the Left Anchor variants, flip `civics.inAnarchy` to `true` or
`economy.goldenAge.isActive` to `false`, or set `religion.stateReligionKey` to
`""` — the overlay degrades to the anarchy pulse, no glow, and the "NONE"
religion state respectively.
