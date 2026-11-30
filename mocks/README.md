# Mocks (Phase 1)

`gamestate.json` is a realistic Phase 1 snapshot (`meta` + `identity`) with an
accented leader name to exercise UTF-8 sanitization end to end. `events.json`
and `goals.json` are forward-looking samples the companion server tolerates.

## Verify the pipeline without Civ IV

```bash
# 1. Exporter syntax / serializer / collector verification (WSL Python 3):
python3 exporter/verify.py

# 2. Deploy dry-run against the paths in .env (no writes):
python3 exporter/deploy.py --dry-run

# 3. Run the server against the mock snapshot:
cd server && node index.js --data-dir ../mocks --host 127.0.0.1 --port 3400

# 4. Open http://localhost:3400/overlay in a browser, or:
curl http://localhost:3400/health
curl http://localhost:3400/api/snapshot

# 5. Automated end-to-end smoke test (spawns the server itself):
cd server && npm run smoke
```

To simulate a turn boundary, copy `gamestate.json` into a temporary directory,
change `meta.turn` and write it back; the polling watcher debounces and
broadcasts the new snapshot to every `/ws` client.
