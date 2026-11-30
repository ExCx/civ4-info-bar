# Assets (generated)

This directory is produced by the offline pipeline in `tools/` and is
**gitignored** — rebuild it after a fresh clone or a mod update:

```bash
cd tools && npm install
node build-assets.js        # ~35s over AND2 + BTS + Vanilla
node verify.js --live       # validates the manifest and icon sizes
```

```
frontend/assets/
├── asset-manifest.json     # key -> relative path, counts, missing, fallbacks
├── leaders/    *.webp      # 128x128, key = lowercase XML type
├── units/      *.webp      # 64x64
├── tech/       *.webp      # 64x64
├── buildings/  *.webp      # 64x64
├── civics/     *.webp      # 64x64
├── religions/  *.webp      # 64x64
└── fallbacks/  *.webp      # 6 generated placeholder icons
```

Keys are lowercase XML types such as `leader_ataturk`, `civic_despotism` or
`religion_judaism`. The companion server rewrites them into absolute
`/assets/…` URLs and substitutes the matching fallback when a key has no art,
so the overlay never renders a broken image.
