# AGENTS.md — Civ IV (A New Dawn) Twitch Info Bar

## 1. Project Overview
A fully automated, broadcast-quality browser overlay for **Twitch streams of Civilization IV: Rise of Mankind — A New Dawn (AND2)**.

- **Target Dimensions:** `1720 x 210 px` (OBS Browser Source).
- **Layout:** a full-width **Top Chyron** (`1720 x 26 px`), and under it a persistent **Left Anchor** (`540 x 184 px`) beside a rotating **Right Stage** (`1180 x 184 px`, 6 slides, `19s` each).
- **Automation:** game-state extraction is 100% automated through an in-game BUG Mod Python plugin. A manual web Control Panel (`/control`) handles only Strategic Goals, Slide Pinning/Rotation and Manual Chyron headlines.

---

## 2. Environment & Repository Layout
This repository lives on **WSL2 (Linux)**. **Civ IV (AND2)** and **OBS** run on **Windows**.

    civ4-info-bar/
    ├── AGENTS.md          # This specification
    ├── start.sh           # One-click launch (validates .env, boots server, prints URLs)
    ├── .env               # Local Windows paths mapped to /mnt/... (gitignored)
    ├── exporter/          # Civ IV Python 2.4 BUG Mod plugin + deploy.py + verify.py
    ├── server/            # Companion Server (Node.js, zero deps: watchers, history, WebSocket, HTTP API)
    ├── frontend/          # 1720x210 OBS overlay (/overlay) + Control Panel (/control) + generated assets
    ├── tools/             # One-time .fpk / XML / .dds -> .webp asset pipeline
    └── mocks/             # Sample JSON snapshots for testing without Civ IV

### `.env` Variables (Never Hardcode Paths)
- `AND2_MOD_DIR`: path to `.../Beyond the Sword/Mods/<AND2 folder>/`
- `CIV4_INSTALL_ROOT`: base Civilization IV installation (for `.fpk` tiers)
- `LIVE_DATA_DIR`: the Windows bridge folder as WSL sees it (e.g. `/mnt/d/Games/civ4-live-data`)
- `LIVE_DATA_WIN_PATH`: the same folder as Windows sees it (rendered into the exporter config by `deploy.py`)
- `SERVER_PORT` (default `3400`), `SERVER_HOST` (default `0.0.0.0`)
- `WATCH_POLL_INTERVAL_MS` (default `500`), `WATCH_DEBOUNCE_MS` (default `200`)

### LAN access (control panel from another device)
The server binds `SERVER_HOST=0.0.0.0`, and the overlay and control pages use only relative URLs. WSL2's default NAT networking only forwards `localhost` from Windows, though, so other devices can't connect until:
1. `C:\Users\<user>\.wslconfig` has `[wsl2]` + `networkingMode=mirrored`, followed by `wsl --shutdown`.
2. Inbound TCP 3400 is allowed (admin PowerShell): a Hyper-V firewall rule for WSL (`New-NetFirewallHyperVRule ... -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -LocalPorts 3400`) plus a Windows Defender rule scoped to the **Private** profile. The LAN connection must be set to Private.

`start.sh` prints the LAN control URL when mirrored networking is active. `/control` has **no authentication**: anyone on the LAN can change goals and the chyron, so keep it on a trusted home network.

### Verification (no Civ IV needed)
```bash
python3 exporter/verify.py          # Python 2.4 syntax audit + mock-GC collectors
cd tools && node verify.js --live   # DDS/FPK/XML fixtures + generated manifest
cd server && npm run smoke          # server + watcher + WebSocket + goals/HTTP API
cd server && node test-history.js   # sparklines, reload trimming, war ledger, chronicle
cd server && node index.js --data-dir ../mocks --host 127.0.0.1 --port 3400   # live preview
```

---

## 3. Non-Negotiable Technical Constraints

### A. In-Game Exporter (`exporter/`) — Strict Python 2.4
Civ IV uses an embedded **Python 2.4** interpreter. Every file in `exporter/` that runs in-game MUST obey these rules (`deploy.py`/`verify.py` are WSL-side Python 3):
1. **No Modern Python Syntax:** no `json` stdlib, no `with` statements, no f-strings, no combined `try/except/finally` blocks, no ternary `a if b else c`, no `collections.defaultdict`, no set literals or comprehensions, no `except X as e`. The plugin has its own tiny JSON serializer (`_dumps`).
2. **UTF-8 Sanitization:** explicitly encode/sanitize all city, leader and civ names (accented characters like *Süleyman* or *Tenochtitlán*).
3. **Zero-Lag (MAF Prevention):** never store turn history or sparklines in Civ IV memory, and never iterate over map tiles/plots. Full snapshots run only on `BeginActivePlayerTurn`, the active player's `EndPlayerTurn`, or the `Ctrl+Shift+I` hotkey.
   - *Allowed exception:* two tiny side files in `LIVE_DATA_DIR`, `recent_techs.json` and `known_techs.json`, keep the "recent techs" list working across game restarts. Don't add more persisted state without a strong reason.
4. **Buffered Event Hooks:** buffer hook output in memory and flush `events.json` from those same turn boundaries (`BeginActivePlayerTurn` and `EndPlayerTurn`). Each flush clears the buffers, so every write of `events.json` is a new, independent batch.
5. **Atomic Writes + Windows File-Lock Guard:** write to `.tmp`, then rename. If Windows locking blocks the rename, try remove-then-rename. If that also fails, skip gracefully and never raise into Civ IV.
6. **Isolated Error Boundaries:** wrap every collector and every hook in its own `try/except`, so one AND2 quirk degrades to `null`/`"N/A"` without breaking BUG Mod.
7. **No Implicit Globals:** there is no module-level `gc`. Use `_context()` (or a local `gc = _context()`) inside every function. A bare `gc.` raises `NameError`, and the error boundary silently swallows it.
8. **Match BTS Hook Signatures Exactly** (read `argsList` by position):
   - `cityAcquired`: `(iPreviousOwner, iNewOwner, pCity, bConquest, bTrade)`
   - `cityRazed`: `(pCity, iPlayer)`
   - `religionSpread`: `(iReligion, iOwner, pSpreadCity)`
   - `unitKilled`: `(pUnit, iAttackerPlayer)`
   - `vassalState`: `(iMasterTeam, iVassalTeam, bVassal)`, which are **team** ids
   - `improvementBuilt`: `(iImprovement, iX, iY)`, which has no player, so use the plot owner
   - `firstContact`: `(iTeamX, iHasMetTeamY)`
9. **BUG Mod Isolation:** register as a standalone BUG module. Never edit AND2 core files. `deploy.py` copies the plugin and its generated config, and adds one marked `<init module="Civ4InfoBarExporter"/>` line to BUG's `init.xml` (idempotent and reversible).

### B. Strict Anti-Spoiler Filtering
The exporter has full C++ engine access, so it MUST filter data down to what the active player legally knows:
- **Diplomacy:** only living (`isAlive()`), legally met (`isHasMet()`) teams/players, excluding barbarians/minor civs. Query war/tech/met on **Team**; query cities/civics/attitude on **Player**.
- **Trade Radar:** filter strictly by the game's native "can trade / willing to trade" flags.
- **Military Power Ratios & Rival Sparklines:** gate strictly by the F9 espionage visibility threshold. Output `null` (`"No Intel"`) when espionage is insufficient.
- **Demographics (F9):** use the game's own Rank / Rival Best / Rival Avg (never reveal which rival is #1).
- **Combat Deltas:** only record actually destroyed units (ignore AND2 ranged bombard, withdrawals, and Barbarians/Animals).
- **Chronicle hooks:** only log events involving the active player (or their team). Never log rival-only actions such as rivals razing cities or rival-to-rival vassalage.

### C. WSL <-> Windows File Watching
- Linux `inotify` does NOT reliably detect Windows writes in `/mnt/...`. The server's `PollingWatcher` stats files on an interval (`500ms`), debounces (`200ms`), and retries reads until it gets complete, valid JSON.
- `gamestate.json` and `events.json` each have **their own watcher**. Each `events.json` write is applied exactly once, deduped by file mtime. That mtime (`lastEventsMtimeMs`) is persisted, so a server restart never re-applies an old batch. An `events.json` whose `campaignId` doesn't match is held until the next snapshot confirms the campaign switch.

### D. OBS Frontend Performance
- **GPU-Only Animations:** animate only `transform` and `opacity` (never `left`/`top`/`width`).
- **30 FPS Target:** calm transitions (`400ms` crossfade + `12px` slide). Chyron at `50 px/sec` (`CHYRON_PX_PER_SEC`, spec range `45–55`).
- **Readability:** body font minimum `16px` (`18–20px` metadata, `22–26px` primary, `32–40px` hero numbers). Small badges (era name, stage labels) may go down to `13–14px`.
- The overlay is plain ES5 with no build step and no framework.

---

## 4. Visual & Layout Specification (`1720 x 210 px`)
- **Theme:** deep slate-navy (`#10151F` at 92% opacity), `1px` burnished gold border (`#C8A253`), inner dividers (`#242E42`).
- **Yield Colors:** Science `#4DA6FF` | Gold `#F4C430` | Food `#6BCB77` | Prod `#E88D4F` | Culture `#C06C84` | Espionage `#38B2AC` | Alert/War `#E63946`.

### Zone 0: Top Chyron (`1720 x 26 px`, full width, `y = 0`)
A dark strip (`#0A0F18`) with a 2px gold bottom border. It is a **queue ticker, not a loop**. `app.js` moves the track with a per-frame `translate3d` (transform only):
  - each headline enters from the right and scrolls across **once**;
  - it is removed from the DOM after it fully leaves the left edge;
  - the next headline is pulled from the current *playlist* only when there's room.

When the playlist changes (a new turn, new events, manual headlines), headlines already on screen **finish their flow**, and the new playlist starts from its first item. **Previous-turn text therefore never reappears.** Items are separated by a `◆` that is **its own element with equal margins on both sides**, so it sits exactly centered between two headlines (never put spacing in the text itself).
- **Manual override:** while `goals.manualChyron` is non-empty, the playlist is only the manual headlines (in gold).
- **Otherwise:** the playlist holds **only current-turn chronicle entries** (`isCurrentTurn`), repeating until the turn changes:
  - **random events first** (`randomEvent`, the long Event Log stories, newest first, in italic warm gold);
  - then the regular entries in the order they happened, colored by in-game color tags (`<color=r,g,b,a>` or `[COLOR_*]`, which are then stripped) or by event type.
  - The overlay drops duplicate headlines after normalizing them.
  - **Bad news is reddish** (`#FF5C5C`), overriding the in-game color tag: anything "destroyed" and "won't trade" offers (`CHYRON_BAD_NEWS`).
- **No side-by-side repeats:** a headline comes back only after at least `CHYRON_MIN_REPEAT_GAP` (3) other headlines have passed. When the current turn has few headlines, the **status lines** (turn/year, leader/civ, current research, "AT WAR") fill in between repeats. If even those run out, the strip leaves a gap (the next headline still enters at the right edge) rather than repeat.
- **Quiet turn:** when the current turn has no events (yet), the status lines are the playlist.

### Zone 1: Left Anchor (`540 x 184 px` at `y = 26`, persistent)
1. **Identity Strip (`540 x 68`):** `58x58` leader portrait (civ-color border), leader/civ name, traits, settings (`Difficulty | Speed | Map`), turn and year. The **era name** is a gold badge pinned to the top-right corner of the left anchor.
2. **Civics & Religion (`540 x 64`):** a dynamic grid for AND2's 8 civic categories (red pulse when `inAnarchy`, gold glow during a Golden Age), plus the state religion icon with Holy City / Shrine / AP Resident badges.
3. **Strategic Goal (`540 x 52`):** a "Strategic Goal" label and **one line** of text. When several `strategicGoals` are set they rotate every `7s`. (The old two-line `primaryPlan` + `shortTermCheck` design has been dropped.)

### Zone 2: Right Stage (`1180 x 184 px` at `y = 26`, rotates every `19s`)
A `3px` progress bar runs along the top edge, tinted crimson in War Mode. There are no indicator dots. Slides:
1. **Economy, Yields & Tech:** 3 columns: Sliders + Treasury/Runway + Yields | Active Tech progress + 3 most recent techs | Monopoly techs & Tradeable-from-AI radar.
2. **Diplomatic Web:** up to **6** rival cards (3x2 grid), sorted by priority (*At War -> Plotting War -> Neighbor -> Score*), plus a "N rivals met" / "Page 1 of N" label. Each card shows portrait (full card height), civ on the top row, attitude border, score with rank ("Score 910 (#1 of 4)"), worst enemy, red fist (WHEOOHRN), vassal/master badges.
3. **Demographics & Trends:** 2 columns: 5-row F9 rank table (GNP, Mfg, Crop, Soldiers, Land) | 3 SVG sparklines (last 40 turns: Score, GNP, Power).
4. **Crown Jewels (Cities):** up to 4 city cards (capital + top prod/sci/GP): population, current build + progress/turns, food/hammer/commerce, happy/health delta, whip-anger countdown. Clean pre-settlement fallback on Turn 0.
5. **Great People & Wonders:** 2 columns: top 2 GP cities with turns left and a segmented odds bar | wonders in progress + owned-wonders icon grid.
6. **Military & War Room:** 3 columns: top unit types + upkeep | power ratios vs. neighbors (espionage-gated) | Great General XP bar, war weariness, and the active war ledger (kills/losses, hammer efficiency).
   - *War Mode:* when `military.isAtWar`, the military slide appears twice per rotation cycle.

---

## 5. JSON Data Contract

### Input 1: `gamestate.json` (Civ IV -> Disk)
- `meta`: `schemaVersion`, `campaignId` *(Leader+Civ+Map+Speed+StartYear)*, `turn`, `yearText`, `timestamp`
- `identity`: `leaderKey`, `leaderName`, `civKey`, `civName`, `civColorHex`, `eraKey`, `traits[]`, `difficulty`, `gameSpeed`, `mapScript`, `gameOptions[]`
- `civics`: `inAnarchy`, `anarchyTurns`, `categories[]` *(`categoryName`, `civicKey`, `civicName`)*
- `religion`: `stateReligionKey`, `stateReligionName`, `ownsHolyCity`, `ownsShrine`, `isApResident`
- `economy`: `sliders` *(science/gold/culture/espionage pct)*, `treasury` *(currentGold, netGpt, runwayTurns: turns until the treasury hits 0 while `netGpt < 0`, else `null`. The overlay shows "N turns", red below 10, or "∞" when the treasury isn't shrinking)*, `yields` *(beakers/culture/espionage)*, `goldenAge` *(isActive, turnsRemaining, gpRequiredForNext)*
- `tech`: `current` *(techKey, techName, progressPct, turnsLeft)*, `recentCompleted[]`, `monopolyTechs[]`, `tradeableFromAi[]`
- `diplomacy`: `rankedCount` (you + met civs), `rivals[]` *(`playerId`, `leaderKey`, `leaderName`, `civKey`, `score`, `scoreRank` = rank by score among you + met civs, 1 = highest, ties share a rank; never the engine's global `getRankPlayer`, which includes unmet civs and unused slots, `attitude`, `isAtWar`, `isPlottingWar`, `worstEnemyLeaderKey`, `vassalOfPlayerId`, `isNeighbor`)*
- `demographics`: `metrics[]` *(5 F9 rows: `rank`, `myValue`, `rivalBest`, `rivalAvg`)*, `powerSeriesPoint` *(score, gnp, power + espionage-gated rival values)*
- `cities`: `totalCityCount`, `isPreSettlement`, `featured[]` *(`name`, `roleTag`, `population`, `buildKey`, `buildName`, `buildProgressPct`, `buildTurnsLeft`, `foodNet`, `hammersNet`, `commerceNet`, `happyDelta`, `healthDelta`, `whipAngerTurns`)*
- `greatPeopleAndWonders`: `gpCandidates[]` *(`cityName`, `turnsLeft`, `odds[]`)*, `wondersInProgress[]`, `ownedWonders[]`
- `military`: `isAtWar`, `unitUpkeepGold`, `greatGeneralXpCurrent`, `greatGeneralXpTarget`, `warWearinessLevel`, `topUnits[]`, `powerRatios[]`

### Input 2: `events.json` (Civ IV -> Disk; flushed at BeginActivePlayerTurn and EndPlayerTurn)
- `meta`: `campaignId`, `turn`. This MUST use the same number as `gamestate.json` `meta.turn` (the in-game display turn, `getGameTurn() + 1`, via `_collect_turn`). The chyron shows only current-turn entries, so an off-by-one hides every event.
  - The **EndPlayerTurn flush is stamped `turn + 1`** (`_flush_events(1)`). The engine fires EndPlayerTurn *after* processing the player's cities (growth, builds, borders), and the player reads that news in the game's log on the next turn.
  - An event may carry its own `turn`, which overrides the batch turn. Random events use `iTurn + 2` (capped at the batch turn), so re-reports on later flushes keep the same turn.
- `chronicleEvents[]`: `{ type, headline, isPlayerInvolved }`. Types include:
  - `techAcquired`, `buildingBuilt`, `projectBuilt`, `changeWar`, `greatPersonBorn`
  - `cityBuilt`, `cityAcquired`, `cityRazed`, `cityGrowth`, `cultureExpansion`
  - `goldenAge`, `goldenAgeEnd`, `religionFounded`, `religionSpread`, `stateReligion`, `corporationFounded`
  - `unitPromoted`, `unitUpgraded`, `unitBuilt`, `unitKilled`, `firstContact`, `goodyReceived`, `improvementBuilt`, `vassalState`
  - `gameMessage`: text captured by patching `CyInterface.addMessage`. Headlines may contain color tags.
  - **World news** (also `type: "randomEvent"`, `isPlayerInvolved: false`): other civs' random events, e.g. "A slave revolt has taken place in the Persian city of Susa". The engine sends these from C++ to every player who has met that civ, so `_collect_world_news()` reads `getEventOccured` on **met civs only**. It checks just the events whose trigger has `<WorldNewsTexts>` (`TRIGGER_EVENTS` in the generated table). The other civ involved must also be met (the engine's own rule). The text is rebuilt with the world-news argument order: `%s1` civ adjective, `%s2` city, `%s3` religion adjective, `%s4` other civ adjective, `%s5` other civ's city, `%s6` corporation.
  - `randomEvent`: **top priority content.** The engine fires random events in C++, so they never reach `addMessage`. At every flush, `_collect_random_events()` reads `player.getEventOccured(e)` for every `EventInfo`. It keeps records from the last 2 turns that belong to the active player, one per trigger. It then rebuilds the Event Log text with `CyTranslator().getText(triggerTextKey, args)`, where the args follow `CvPlayer::initTriggeredData`: `%s1` other civ adjective, `%s2` city, `%s3` unit, `%s4` religion adjective, `%s5` building, `%s6` other player's city, `%s7` terrain, `%s8` improvement, `%s9` bonus, `%s10` route, `%s11` corporation. It uses the first trigger text valid for the player's era. **The AND2 DLL does not expose `CvEventTriggerInfo.getNumTexts/getText/getTextEra`**, so `deploy.py` extracts `EVENTTRIGGER_* -> [(TXT_KEY, ERA)]` from `CIV4EventTriggerInfos.xml` (plus `Assets/Modules`) into the generated `Civ4InfoBarEventTexts.py`, and the exporter reads that table. If neither is available it falls back to the event description. It keeps no state; the server removes the repeats.
- `combatDeltas[]`: `{ enemyPlayerId, result: "KILLED"|"LOST", unitKey, hammerCost }`

### Input 3: `goals.json` (Control Panel -> Companion Server, stored in `LIVE_DATA_DIR`)
- `strategicGoals[]`: up to 8 goals, 600 chars each, rotated on the left anchor. This is the source of truth.
- `primaryPlan`: mirrors `strategicGoals[0]` (kept for compatibility). `shortTermCheck` is always `""` (deprecated).
- `uiOverrides`: `{ pinnedSlide: null|1..6, pauseRotation, advanceNonce }`. Bumping `advanceNonce` tells the overlay to advance one slide.
- `manualChyron[]`: up to 12 headlines, 280 chars each. While non-empty, it replaces the chronicle in the chyron.

### Output: Merged WebSocket Payload (Companion Server -> OBS, `ws://host:port/ws`)
- `type`: `"snapshot"` (or `"waiting"` before any gamestate exists)
- `snapshot`: the latest `gamestate.json`
- `assets` / `assetFallbacks`: XML key -> local `/assets/...` URL map and per-category fallback icons
- `goals`: the latest `goals.json`
- `history`:
  - `sparklines` `{score, gnp, power}`: 40-point rolling arrays
  - `sparklineTurns`: a parallel array of turn numbers for each point
  - `warLedger[]`: per enemy: kills, losses, hammer totals, `hammerEfficiency`; reset on peace
- `chronicle[]`: the last 30 deduplicated events (`type|headline`), each with `turn` and `isCurrentTurn`
- `status`: lastTurn, lastWriteAt, lastBroadcastAt, watcher state, client count

### Server-side history rules (`server/history.js`)
- **Sparklines:** each snapshot records one point per series at its turn. Any existing points **at or after** that turn are dropped first. This handles a save-reload into the past (`turn <= lastTurn`) and replaces the Begin/End double snapshot of the same turn. Trimming goes by turn number, never by array position.
- **War Ledger:** accumulated from every `events.json` batch, pruned to enemies we're still at war with, cleared on peace or on a reload into an earlier turn.
- **Chronicle:** an event is tagged with the `events.json` turn. `isCurrentTurn` is recomputed from the stored `turn` against the latest snapshot turn.
  - **Dedupe** uses `headlineKey()`: color/markup tags stripped, lowercased, trailing punctuation removed. The type is ignored, so the same news from a hook and from the in-game log shows only once.
  - A repeat reported for a **newer turn refreshes** the existing entry: it takes the newer turn, moves to the end, and keeps the colored version of the text. It is not dropped. Same-turn repeats are no-ops.
  - **Retention:** the newest 30 regular entries **plus** the newest 40 `randomEvent` entries (stories + world news), so routine messages can never push the stories out.
- **Persistence:** `history-state.json` (in the data dir) survives server restarts. When the campaign changes, the old history is archived to `campaigns/<campaignId>/history.json`.

### HTTP API (Stream Deck / AHK triggers)
- `GET /health`: uptime, watcher, clients, asset summary
- `GET /api/snapshot`: the current merged payload. `GET /api/assets`: asset status.
- `GET|POST /api/goals`: read/replace `goals.json` (validated by `normalizeGoals`)
- `POST /api/slide/pin` with `{slide: 1..6 | 0 | "auto"}`, or `POST /api/slide/pin/:id`
- `POST /api/slide/next`: unpin, unpause, advance one slide
- `POST /api/rotation/toggle`: pause/resume rotation

---

## 6. Asset Extraction Pipeline (`tools/`)
A one-time offline script (`node build-assets.js`, about 35s, about 1175 icons):
1. Index `.fpk` archives in 4-tier priority order: Vanilla -> Warlords -> BTS -> AND2 (highest). Loose files beat archive contents within a tier, and nothing is extracted to disk.
2. Recursively scan `Assets/XML/` and `Assets/Modules/` (AND2 modular loading) to map XML `<Type>` -> `<ArtDefineTag>` -> `<Button>` path.
3. Handle both standalone `.dds` files and comma-prefixed **sprite sheet atlases** (`,path,atlas.dds,col,row`, 1-indexed `64x64` cells). DDS is decoded in pure JS (`lib/dds.js`).
4. Convert to `.webp` (`128x128` for leaders, `64x64` for icons), saved by lowercase XML key (e.g. `/assets/leaders/leader_pericles.webp`).
5. Generate `asset-manifest.json` and 6 category fallback icons (`leader`, `unit`, `tech`, `building`, `civic`, `religion`). Generated art is gitignored.

---

## 7. Status & Working Rules
Phases 1–5 of the original roadmap are **complete**: end-to-end pipeline; assets, Left Anchor and Control Panel; the 6 slides; history, sparklines, chyron and War Room; stream hardening (health strip, HTTP triggers, `start.sh`). Work now happens as **incremental fixes and polish**, driven by testing on a live stream.

**Agent rules:**
- Keep each change focused, and verify it against `mocks/` and the test commands in §2 before calling it done.
- When a design decision changes, update this file in the same change.
- Anything that touches `exporter/` must keep `python3 exporter/verify.py` passing (Python 2.4 audit).

### Known limitations
- When a trigger has several era-valid texts, the engine picks one at random. The exporter can't see which, so it shows the first valid one. The wording may then differ slightly from the in-game Event Log, though the event itself is the same.
- The trigger-text table is generated at deploy time, so **re-run `deploy.py` after updating AND2**, or new events will fall back to short descriptions. `exporter.log` says so once if the table is missing.
- **Always fully restart Civ IV after `deploy.py`.** Loading a save in a running game after `.py` files changed makes Civ IV hot-reload Python without running `CvAppInterface.init()`. That leaves a bare `sys.stdout` that fails on unicode, so AND2's own `pyPrint` calls raise "Error in cityGrowth/cultureExpansion event handler". The exporter's `init()` reinstalls `CvUtil.RedirectDebug/RedirectError` as a safety net.
- The `CyInterface.addMessage` patch only sees messages sent from **Python**. Most engine messages come from the C++ DLL and bypass it. Coverage of in-game log messages is therefore partial, and hasn't been verified against every AND2 message type.
- Hook signatures in §3.A.8 follow BTS/BUG. If AND2's DLL changes any of them, the hook degrades silently (it is caught by its error boundary and logged via `_log`).
