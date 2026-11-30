# AGENTS.md — Civ IV (A New Dawn) Twitch Info Bar

## 1. Project Overview
Build a fully automated, broadcast-quality browser overlay for **Twitch streams of Civilization IV: Rise of Mankind — A New Dawn (AND2)**.

- **Target Dimensions:** `2400 x 320 px` (OBS Browser Source).
- **Core Concept:** A persistent **Left Anchor** (`640 x 284 px`), a rotating **Right Stage** (`1760 x 284 px`, 6 slides cycling every 18–20s), and a continuous **Bottom Chyron** (`2400 x 36 px`).
- **Automation:** 100% automated game-state extraction via an in-game BUG Mod Python plugin, paired with a manual web Control Panel (`/control`) strictly for Strategic Goals, Slide Pinning, and Chyron Injections.

---

## 2. Environment & Repository Layout
This repository lives on **WSL2 (Linux)**, while **Civ IV (AND2)** and **OBS** run on **Windows**.

    civ4-info-bar/
    ├── AGENTS.md          # This specification
    ├── .env               # Local Windows paths mapped to /mnt/c/... (gitignored)
    ├── exporter/          # Civ IV Python 2.4 BUG Mod plugin + deploy script
    ├── server/            # Companion Server (Node.js: watcher, history, WebSockets, assets)
    ├── frontend/          # 2400x320 OBS overlay (/overlay) + Control Panel (/control)
    ├── tools/             # One-time .fpk / XML / .dds -> .webp asset pipeline
    └── mocks/             # Sample JSON snapshots for autonomous testing without Civ IV

### Required `.env` Variables (Do Not Hardcode Paths)
- `AND2_MOD_DIR`: Path to `.../Beyond the Sword/Mods/Rise of Mankind - A New Dawn/`
- `CIV4_INSTALL_ROOT`: Path to base Civilization IV installation (for `.fpk` extraction)
- `LIVE_DATA_DIR`: Windows bridge folder (e.g., `/mnt/c/civ4-live-data/`) where Civ IV writes JSON
- `SERVER_PORT`: Local server port (default `3400`)

---

## 3. Non-Negotiable Technical Constraints

### A. In-Game Exporter (`exporter/`) — Strict Python 2.4
Civ IV uses an embedded **Python 2.4** interpreter. Every file in `exporter/` MUST obey:
1. **No Modern Python Syntax:** No `json` stdlib, no `with` statements, no f-strings, no combined `try/except/finally` blocks, no ternary `a if b else c`, no `collections.defaultdict`, and no set literals. Write a tiny self-contained JSON serializer.
2. **UTF-8 Sanitization:** Explicitly encode/sanitize all city, leader, and civ names (accented characters like *Süleyman* or *Tenochtitlán* will crash naive Python 2.4 serializers).
3. **Stateless & Zero-Lag (MAF Prevention):** Never store turn history or sparklines in Civ IV memory. Never iterate over map tiles/plots. Only run full snapshots on `BeginActivePlayerTurn`, `EndPlayerTurn`, or a manual hotkey.
4. **Buffered Event Hooks:** Buffer `CombatResult`, `BuildingBuilt`, `TechAcquired`, `ChangeWar`, and `GreatPersonBorn` in memory and flush `events.json` **once per turn** to avoid disk-I/O stutter during large wars.
5. **Atomic Writes + Windows File-Lock Guard:** Write to a `.tmp` file, then rename. If Windows file-locking blocks a rename, skip gracefully—never raise an unhandled exception into Civ IV.
6. **Isolated Error Boundaries:** Wrap every data collector (Yields, Diplomacy, Cities, etc.) in its own `try/except` so one AND2 quirk returns `null`/`"N/A"` without breaking BUG Mod.
7. **BUG Mod Isolation:** Register as a standalone BUG Mod plugin module. Never edit AND2 core files directly; deploy from `exporter/` via a copy script.

### B. Strict Anti-Spoiler Filtering
The exporter has full C++ engine access and MUST strictly filter data by what the active player legally knows:
- **Diplomacy:** Only living (`isAlive()`), legally met (`hasMet()`) teams/players. Query war/tech/met on **Team**; query cities/civics/attitude on **Player**.
- **Trade Radar:** Filter strictly by the game's native "can trade / willing to trade" flags.
- **Military Power Ratios & Rival Sparklines:** Gate strictly by the F9 espionage visibility threshold; output `null` (`"No Intel"`) if espionage is insufficient.
- **Demographics (F9):** Use the game's own Rank / Rival Best / Rival Avg calculations (never reveal which rival is #1).
- **Combat Deltas:** Only record actually destroyed units (ignore AND2 ranged bombard, withdrawals, and Barbarians/Animals).

### C. WSL <-> Windows File Watching
- Linux `inotify` does NOT reliably detect Windows writes in `/mnt/c/...`. The Companion Server's file watcher MUST use **polling mode** (e.g., `500ms` interval) with a `150–250ms` debounce and retry-on-read guard.

### D. OBS Frontend Performance
- **GPU-Only Animations:** Animate only `transform` and `opacity` (never `left`/`top`/`width`).
- **30 FPS Target:** Smooth, calm transitions (`400ms` crossfade + `12px` slide; chyron at `45–55 px/sec`).
- **Readability:** Minimum font size `16px` (`18–20px` metadata, `22–26px` primary, `32–40px` hero numbers).

---

## 4. Visual & Layout Specification (`2400 x 320 px`)
- **Theme:** Deep slate-navy (`#10151F` at 92% opacity), `1px` burnished gold borders (`#C8A253`), inner dividers (`#242E42`).
- **Yield Colors:** Science `#4DA6FF` | Gold `#F4C430` | Food `#6BCB77` | Prod `#E88D4F` | Culture `#C06C84` | Espionage `#38B2AC` | Alert/War `#E63946`.

### Zone 1: Left Anchor (`640 x 284 px` — Persistent)
1. **Identity Strip (`640 x 96`):** `84x84` Leader Portrait (civ-color border + Era badge), Leader/Civ Name, Traits, Settings (`Difficulty | Speed | Map | Options`), Turn & Year.
2. **Civics & Religion (`640 x 84`):** Dynamic **2x4 grid** for AND2's 8 civic categories (red pulse if `inAnarchy`, gold glow if Golden Age) + State Religion icon with Holy City / Shrine / AP Resident badges.
3. **Strategic Goal Box (`640 x 104`):** Gold left accent bar. Line 1: `primaryPlan`. Line 2: `shortTermCheck`.

### Zone 2: Right Stage (`1760 x 284 px` — Rotates Every 18–20s)
Top edge includes a `3px` slide progress bar (tinted crimson during War Mode) and slide indicator dots.
1. **Economy, Yields & Tech:** 3 cols — Sliders + Treasury/Runway + Yields/GA | Active Tech progress + recent 3 techs | Monopoly & Tradeable Tech Radar.
2. **Diplomatic Web:** Up to 8 Rival Cards sorted by priority (*At War -> Plotting War -> Neighbor -> Score*), auto-paging if >8 met. Shows Portrait, Attitude border, Score/Rank, Worst Enemy, Red Fist (WHEOOHRN), Vassal/Master link.
3. **Demographics & Trends:** 2 cols — 5-row F9 Rank Table (GNP, Mfg, Crop, Soldiers, Land) | 3 SVG Sparklines (last 40 turns: Score, GNP, Power).
4. **Crown Jewels (Cities):** 4–5 City Cards (Capital + top Prod/Sci/GP). Pop, current build + progress, Food/Hammer/Commerce, Happy/Health delta, Whip Anger countdown. Clean Pre-Settlement fallback on Turn 0.
5. **Great People & Wonders:** 2 cols — Top 3 GP cities with turns left & segmented odds bar | Wonders in progress + Owned Wonders icon grid.
6. **Military & War Room:** 3 cols — Top 6 unit types + upkeep | Power Ratios vs. top 4 neighbors | GG XP bar, War Weariness, and active War Ledger (Kills/Losses, Hammer Efficiency, Cities Captured). *War Mode:* Double rotation weight when `isAtWar == true`.

### Zone 3: Bottom Chyron (`2400 x 36 px` — Continuous Scroll)
Scrolling chronicle of major game milestones + manual chyron injections. Current-turn events highlighted in gold.

---

## 5. JSON Data Contract

### Input 1: `gamestate.json` (Civ IV -> Disk)
- `meta`: `schemaVersion`, `campaignId` *(Leader+Civ+Map+Speed+StartYear)*, `turn`, `yearText`, `timestamp`
- `identity`: `leaderKey`, `leaderName`, `civKey`, `civName`, `civColorHex`, `eraKey`, `traits[]`, `difficulty`, `gameSpeed`, `mapScript`, `gameOptions[]`
- `civics`: `inAnarchy`, `anarchyTurns`, `categories[]` *(`categoryName`, `civicKey`, `civicName`)*
- `religion`: `stateReligionKey`, `stateReligionName`, `ownsHolyCity`, `ownsShrine`, `isApResident`
- `economy`: `sliders` *(science/gold/culture/espionage pct)*, `treasury` *(currentGold, netGpt, runwayTurns)*, `yields` *(beakers/culture/espionage)*, `goldenAge` *(isActive, turnsRemaining, gpRequiredForNext)*
- `tech`: `current` *(techKey, techName, progressPct, turnsLeft)*, `recentCompleted[]`, `monopolyTechs[]`, `tradeableFromAi[]`
- `diplomacy`: `rivals[]` *(`playerId`, `leaderKey`, `leaderName`, `civKey`, `score`, `scoreRank`, `attitude`, `isAtWar`, `isPlottingWar`, `worstEnemyLeaderKey`, `vassalOfPlayerId`, `isNeighbor`)*
- `demographics`: `metrics[]` *(5 F9 rows: `rank`, `myValue`, `rivalBest`, `rivalAvg`)*, `powerSeriesPoint` *(score, gnp, power + espionage-gated rival values)*
- `cities`: `totalCityCount`, `isPreSettlement`, `featured[]` *(`name`, `roleTag`, `population`, `buildKey`, `buildName`, `buildProgressPct`, `buildTurnsLeft`, `foodNet`, `hammersNet`, `commerceNet`, `happyDelta`, `healthDelta`, `whipAngerTurns`)*
- `greatPeopleAndWonders`: `gpCandidates[]` *(`cityName`, `turnsLeft`, `odds[]`)*, `wondersInProgress[]`, `ownedWonders[]`
- `military`: `isAtWar`, `unitUpkeepGold`, `greatGeneralXpCurrent`, `greatGeneralXpTarget`, `warWearinessLevel`, `topUnits[]`, `powerRatios[]`

### Input 2: `events.json` (Civ IV -> Disk, Flushed Once/Turn)
- `meta`: `campaignId`, `turn`
- `chronicleEvents[]`: `{ type, headline, isPlayerInvolved }`
- `combatDeltas[]`: `{ enemyPlayerId, result: "KILLED"|"LOST", unitKey, hammerCost }`

### Input 3: `goals.json` (Control Panel -> Companion Server)
- `primaryPlan`, `shortTermCheck`, `uiOverrides`: `{ pinnedSlide, pauseRotation }`, `manualChyron[]`

### Output: Merged WebSocket Payload (Companion Server -> OBS)
- `snapshot`: Latest `gamestate.json` with XML keys resolved to local `/assets/...` URLs
- `goals`: Latest `goals.json`
- `history`: `sparklines` (40-turn rolling arrays, auto-trimmed on save reload when `turn <= lastTurn`) + `warLedger` (per-war kills/losses/hammer ratio, reset on peace)
- `chronicle`: Last 25–30 deduplicated events tagged with `isCurrentTurn`

---

## 6. Asset Extraction Pipeline (`tools/`)
One-time offline script:
1. Unpack `.fpk` archives in 4-tier priority order: Vanilla -> Warlords -> BTS -> AND2 (highest).
2. Recursively scan `Assets/XML/` AND `Assets/Modules/` (AND2 modular loading) to map XML `<Type>` -> `<ArtDefineTag>` -> `<Button>` path.
3. Handle both standalone `.dds` files AND comma-prefixed **Sprite Sheet Atlases** (`,path,atlas.dds,col,row` — 1-indexed `64x64` cells).
4. Convert to `.webp` (`128x128` for leaders, `64x64` for icons), saved by lowercase XML key (e.g., `/assets/leaders/leader_pericles.webp`).
5. Generate `asset-manifest.json` and 6 category fallback icons (`leader`, `unit`, `tech`, `building`, `civic`, `religion`).

---

## 7. Phased Implementation Roadmap
**Agent Rule:** Work **strictly one phase at a time**. Complete and verify each phase using `mocks/` before moving to the next.

- **Phase 1 — End-to-End Pipeline:** Minimal Python 2.4 BUG plugin (`meta` + `identity`), Companion Server polling watcher + WebSocket, barebones `2400x320` overlay.
- **Phase 2 — Assets, Left Anchor & Control Panel:** `.fpk`/XML/`.dds` -> `.webp` pipeline + fallbacks, full Left Anchor UI, dark-mode `/control` dashboard (`goals.json`).
- **Phase 3 — The 6 Rotating Slides:** Full snapshot collectors in `exporter/` with anti-spoiler filtering, all 6 slides + progress bar + Slide Pinner, tested against Turn 0, Anarchy, and Late-Game mocks.
- **Phase 4 — History, Sparklines, Chyron & War Room:** Buffered `events.json` hooks, Campaign ID detection, Save-Reload trimming (`turn <= lastTurn`), 40-turn sparklines, War Ledger, War Mode priority, Bottom Chyron + manual injector.
- **Phase 5 — Stream Hardening:** OBS 30 FPS / GPU animation audit, System Health Strip in `/control` (OBS status, last turn, missing assets), HTTP API triggers for Stream Deck/AHK, one-click launch script.