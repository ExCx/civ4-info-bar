# Asset Pipeline (Phase 2)

Offline Node.js pipeline that turns the game's `.fpk` archives, XML and `.dds`
button art into browser-ready `.webp` icons under `frontend/assets/`.

```bash
cd tools && npm install      # sharp + fast-xml-parser (needs network once)
node build-assets.js         # full run
node verify.js               # synthetic fixtures, no game install needed
node verify.js --live        # also validate the generated manifest/assets
```

Paths come from `../.env` (`AND2_MOD_DIR`, `CIV4_INSTALL_ROOT`); nothing is
hardcoded. A full run over AND2 + BTS + Vanilla takes roughly 35 seconds and
writes 1175 icons.

## What it does

1. **Indexes FPKs** in four tiers, highest priority first:
   `AND2 > BTS > Warlords > Vanilla`. Loose files beat archive contents inside a
   tier, matching the engine. Only referenced entries are read and decoded in
   memory — no archive is ever extracted to disk.
2. **Maps XML keys to buttons.** `Assets/XML/` and `Assets/Modules/` are walked
   tier by tier (low → high) so AND2 silently overrides BTS:
   - `Civ4LeaderHeadInfos.xml` → `<ArtDefineTag>` → `Civ4ArtDefines_Leaderhead.xml`
   - `Civ4UnitInfos.xml` → first `<UnitMeshGroup><EarlyArtDefineTag>` →
     `Civ4ArtDefines_Unit.xml` (conventional `ART_DEF_UNIT_<TYPE>` fallback)
   - `Civ4BuildingInfos.xml` → `<ArtDefineTag>` → `Civ4ArtDefines_Building.xml`
   - `Civ4CivicInfos.xml`, `Civ4ReligionInfo.xml`, `Civ4TechInfos.xml` carry
     `<Button>` directly
3. **Parses both button forms:**
   `Art/Interface/Buttons/Religions/Jewish.dds` (standalone) and
   `,standalone.dds,Atlas.dds,col,row` (1-indexed 64×64 cell, atlas preferred
   with the standalone file as fallback).
4. **Decodes DDS in pure JS** (`lib/dds.js`): DXT1/2/3/4/5, BC4/ATI1, and
   uncompressed masked RGBA/BGRA/RGB/16-bit. `sharp` cannot read DDS, so only
   the top mip level is decoded into raw RGBA and then handed to `sharp`.
5. **Encodes WebP**: leaders 128×128, all other icons 64×64, keyed by the
   lowercase XML type (`leaders/leader_ataturk.webp`, `civics/civic_despotism.webp`).
6. **Generates `asset-manifest.json`** (`assets`, `fallbacks`, `counts`,
   `missing`, `source`, `generatedAt`) plus six fallback icons in
   `fallbacks/{leader,unit,tech,building,civic,religion}.webp`.

## Options

| Flag | Meaning |
| --- | --- |
| `--dry-run` | Resolve/decode everything, write nothing |
| `--only=leaders,units,…` | Limit categories (manifest entries are preserved) |
| `--limit=<n>` | Cap assets per category |
| `--force` | Re-encode even when the `.webp` exists |
| `--concurrency=<n>` | Parallel encode jobs (default 8) |
| `--assets-dir=<path>` | Output root (default `frontend/assets`) |
| `--verbose`, `-v` | Log every resolved source and output |

A partial `--only` run merges into the previous manifest and skips stale-file
pruning, so the overlay never loses icons it still needs. A full run prunes
`.webp` files whose key disappeared from the XML.

## Layout

```
tools/
├── build-assets.js      # CLI: tiers -> XML map -> decode -> webp -> manifest
├── verify.js            # synthetic FPK/DDS/XML fixtures + --live checks
└── lib/
    ├── config.js        # .env loading + tier resolution
    ├── fpk.js           # FPK v4 index reader + layered AssetResolver
    ├── dds.js           # DDS/DXT/BC4/uncompressed decoder
    ├── button.js        # `<Button>` spec parser
    ├── xml-map.js       # Type -> ArtDefineTag -> Button mapping
    └── fallbacks.js     # inline-SVG fallback icons rasterized by sharp
```

## Known limits

- DX10 extended DDS headers are rejected (Civ IV never ships them).
- Only the top mip level is decoded; icons are 64×64 anyway.
- `.dds` conversion is one-way. Re-run the pipeline after changing mod art.
- Generated output is gitignored: it can be rebuilt from the game install.
