# Exporter (Phase 2)

`Civ4InfoBarExporter.py` is a standalone Python 2.4 BUG Mod module. It writes
`meta`, `identity`, `civics`, `religion`, `economy`, `tech`, `diplomacy`,
`demographics`, `cities`, `greatPeopleAndWonders` and `military` to
`<LIVE_DATA_WIN_PATH>\gamestate.json`.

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

## Phase 2 collectors

| Section | Source | Notes |
| --- | --- | --- |
| `civics.categories[]` | `gc.getNumCivicOptionInfos()` + `player.getCivics(i)` | Dynamic, so AND2's 8 categories work without hardcoding |
| `civics.inAnarchy` / `anarchyTurns` | `player.isAnarchy()` / `getAnarchyTurns()` | Drives the red pulse |
| `religion.stateReligionKey/Name` | `player.getStateReligion()` → `gc.getReligionInfo()` | Empty string when none |
| `religion.ownsHolyCity` | `player.hasHolyCity(idx)` | |
| `religion.ownsShrine` | `CvBuildingInfo.getHolyCity()` + `player.countNumBuildings()` | Shrines carry no `VoteSourceType` in AND2, so no name matching |
| `religion.isApResident` | `game.getSecretaryGeneral(DIPLOVOTE_POPE) == player.getTeam()` | Returns `TeamTypes`, not a player |
| `economy.goldenAge.isActive` | `player.isGoldenAge()` | Drives the gold glow |
| `economy.goldenAge.turnsRemaining` | `player.getGoldenAgeTurns()` | |
| `economy.goldenAge.gpRequiredForNext` | `player.greatPeopleThreshold(False)` | |

## Phase 3 collectors

| Section | Source | Anti-spoiler notes |
| --- | --- | --- |
| `economy` | `player.getCommercePercent/Rate`, `getGold`, `getGoldPerTurn` | Sliders + treasury + yields |
| `tech` | `player.getCurrentResearch`, team `getResearchProgress/Cost`, `getResearchTurnsLeft` | recent = diff vs. last snapshot; monopoly = techs no met rival has; tradeable via `TradeData`/`canTradeItem` |
| `diplomacy.rivals[]` | met, alive players only | war/tech/met on **Team**; cities/civics/attitude on **Player** |
| `demographics` | city yield sums + `getPower`/`getTotalLand` | rival best/avg only for rivals visible via the see-demographics espionage mission |
| `cities.featured[]` | capital + top prod/sci/GP cities | happy/health deltas; whip anger timer |
| `greatPeopleAndWonders` | `getGreatPeopleRate/Progress`, wonder buildings (maxGlobalInstances==1) | top 2 GP cities with odds |
| `military` | `getPower`, unit counts, `getCombatExperience` | power ratios gated by espionage visibility (null = "No Intel") |

Every call above was checked against the C++ headers shipped with AND2
(`CvGameCoreDLL/CyPlayer.h`, `CyGame.h`, `CvInfos.h`) rather than guessed.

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

`verify.py` statically rejects syntax Python 2.4 cannot parse and then exercises
the serializer, the atomic writer and every collector against a fake GC — both
the normal case (8 civics, Judaism with all badges, active Golden Age) and the
degraded case (anarchy, no state religion, no Golden Age).
