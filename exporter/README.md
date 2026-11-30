# Exporter (Phase 1)

`Civ4InfoBarExporter.py` is a standalone Python 2.4 BUG Mod module. It writes
only `meta` and `identity` to `<LIVE_DATA_WIN_PATH>\gamestate.json`.

## Behaviour

- Registered by BUG through one marked `<init module="Civ4InfoBarExporter"/>`
  line in `Assets/Config/init.xml`. No AND2 game-logic file is edited.
- Full snapshot on `BeginActivePlayerTurn` and `EndPlayerTurn`.
- Manual refresh with **Ctrl+Shift+I** (`kbdEvent` handler).
- No per-turn state is stored in Civ IV memory; no map/plot iteration.
- Every collector is individually guarded. Failures fall back to `N/A` /
  empty values and are appended to `exporter.log` in the bridge folder.
- Atomic writes: UTF-8 payload to `gamestate.json.tmp`, `fsync`, then rename.
  If Windows file locking blocks the rename, the write is skipped silently
  and the `.tmp` file is left for diagnosis.
- JSON is produced by a tiny self-contained serializer (no `json` module),
  with accented names encoded to UTF-8 and control characters escaped.

## Deploy (run from WSL)

```bash
python3 exporter/deploy.py --dry-run   # show exactly what would change
python3 exporter/deploy.py             # copy plugin + render config + register
python3 exporter/deploy.py --verify    # confirm deployed state
python3 exporter/deploy.py --uninstall # remove files and registry entry
```

`deploy.py` reads `.env` (never hardcodes paths). The Windows bridge path
(`LIVE_DATA_WIN_PATH`) is rendered into `Civ4InfoBarExporterConfig.py`. An
original copy of `init.xml` is saved as `init.xml.civ4-info-bar.bak` before the
first patch; registration is idempotent and delimited by marker comments.

After deploying, restart Civ IV (or load a save). Verify locally with:

```bash
python3 exporter/verify.py   # Python 2.4 syntax audit + mock-GC runtime tests
```
