#!/usr/bin/env node
'use strict';

/**
 * Offline asset pipeline: .fpk / loose .dds / XML -> WebP files under frontend/assets.
 *
 * Usage: node tools/build-assets.js [--dry-run] [--only=leaders,units,...]
 *
 * Paths come from .env (AND2_MOD_DIR, CIV4_INSTALL_ROOT), never from constants.
 */

const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { resolveToolConfig, usage } = require('./lib/config');
const { buildMappings } = require('./lib/xml-map');
const { AssetResolver } = require('./lib/fpk');
const { decodeDds } = require('./lib/dds');
const { writeFallbacks } = require('./lib/fallbacks');

const CATEGORIES = {
  leaders: { dir: 'leaders', size: 128, fallback: 'leader' },
  units: { dir: 'units', size: 64, fallback: 'unit' },
  tech: { dir: 'tech', size: 64, fallback: 'tech' },
  buildings: { dir: 'buildings', size: 64, fallback: 'building' },
  civics: { dir: 'civics', size: 64, fallback: 'civic' },
  religions: { dir: 'religions', size: 64, fallback: 'religion' },
};

const ATLAS_CELL = 64;

function safeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '') || 'unknown';
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

async function runPool(items, limit, worker) {
  let cursor = 0;
  const runners = [];
  const count = Math.max(1, Math.min(limit, items.length));
  for (let i = 0; i < count; i += 1) {
    runners.push((async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        await worker(items[index], index);
      }
    })());
  }
  await Promise.all(runners);
}

async function encodeAsset(sharpModule, resolver, entry, category, targetSize) {
  const spec = entry.spec;
  const attempts = [];
  if (spec.atlas) attempts.push({ kind: 'atlas', file: spec.atlas });
  if (spec.standalone) attempts.push({ kind: 'standalone', file: spec.standalone });

  const problems = [];
  for (const attempt of attempts) {
    const source = resolver.resolve(attempt.file);
    if (!source) {
      problems.push(attempt.file + ' (not found)');
      continue;
    }
    let decoded;
    try {
      decoded = decodeDds(resolver.read(source));
    } catch (error) {
      problems.push(attempt.file + ' (' + error.message + ')');
      continue;
    }

    let image = sharpModule(decoded.data, {
      raw: { width: decoded.width, height: decoded.height, channels: 4 },
    });

    if (attempt.kind === 'atlas') {
      const x = (spec.col - 1) * ATLAS_CELL;
      const y = (spec.row - 1) * ATLAS_CELL;
      if (x + ATLAS_CELL > decoded.width || y + ATLAS_CELL > decoded.height) {
        problems.push(
          attempt.file + ' (atlas ' + decoded.width + 'x' + decoded.height + ' has no cell ' + spec.col + ',' + spec.row + ')'
        );
        continue;
      }
      image = image.extract({ left: x, top: y, width: ATLAS_CELL, height: ATLAS_CELL });
    }

    const buffer = await image
      .resize(targetSize, targetSize, { fit: 'cover', kernel: 'lanczos3' })
      .webp({ quality: 92, alphaQuality: 100, effort: 4 })
      .toBuffer();

    return {
      buffer,
      source: source.kind === 'fpk' ? source.file + ':' + source.entry.name : source.file,
      via: attempt.kind,
      format: decoded.format,
      width: decoded.width,
      height: decoded.height,
    };
  }

  throw new Error(problems.length ? problems.join('; ') : 'no button art path');
}

function pruneMissing(dir, presentKeys) {
  let removed = 0;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    return 0;
  }
  for (const name of names) {
    if (!name.endsWith('.webp')) continue;
    const key = name.slice(0, -'.webp'.length);
    if (!presentKeys.has(key)) {
      fs.unlinkSync(path.join(dir, name));
      removed += 1;
    }
  }
  return removed;
}

async function main() {
  const config = resolveToolConfig();
  const flags = config.flags;
  if (flags.help) {
    console.log(usage());
    return;
  }
  if (!config.and2 || !config.civ4) {
    throw new Error('AND2_MOD_DIR and CIV4_INSTALL_ROOT must be set in .env');
  }
  for (const tier of config.tiers) {
    if (!fs.existsSync(tier.dir)) {
      console.warn(`warning: ${tier.label} assets folder is missing: ${tier.dir}`);
    }
  }

  const selected = Object.keys(CATEGORIES).filter(
    (name) => !flags.only || flags.only.includes(name)
  );
  if (selected.length === 0) throw new Error('No matching categories in --only');

  const log = flags.verbose ? (message) => console.log('  ' + message) : () => {};
  const resolver = new AssetResolver(config.tiers);
  const startedAt = Date.now();
  console.log('Civ IV info bar asset pipeline');
  console.log('  output : ' + config.assetsDir);
  console.log('  mode   : ' + (flags.dryRun ? 'dry run (nothing written)' : 'write') + (flags.force ? ' + force' : ''));
  console.log('  tiers  : ' + config.tiers.map((tier) => tier.id).join(' > '));

  resolver.openArchives(log);
  console.log('  archives: ' + Array.from(resolver.archives.keys()).length + ' indexed');

  const mappings = buildMappings({ tiers: config.tiers });
  for (const warning of mappings.warnings) console.warn('warning: ' + warning);
  console.log(
    '  XML     : ' +
      Object.entries(mappings.counts)
        .map(([name, count]) => `${name}=${count}`)
        .join(' ')
  );

  const manifestFile = path.join(config.assetsDir, 'asset-manifest.json');
  let previousManifest = null;
  try {
    previousManifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch (error) {
    previousManifest = null;
  }

  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: {
      and2: config.and2,
      civ4: config.civ4,
      tiers: config.tiers.map((tier) => ({
        id: tier.id,
        label: tier.label,
        dir: tier.dir,
        archives: Array.from(resolver.archives.keys()).filter((file) => file.startsWith(tier.dir)),
      })),
    },
    sizes: { leader: 128, icon: 64 },
    counts: {},
    assets: {},
    fallbacks: {},
    missing: {},
    warnings: mappings.warnings.slice(0, 50),
  };

  // A partial run (--only / --limit) must not silently drop the rest of the
  // manifest, or the overlay would lose every unselected icon.
  if (previousManifest && (flags.only || flags.limit > 0)) {
    const selectedDirs = new Set(selected.map((name) => CATEGORIES[name].dir));
    for (const [key, relative] of Object.entries(previousManifest.assets || {})) {
      if (!selectedDirs.has(String(relative).split('/')[0])) manifest.assets[key] = relative;
    }
    for (const [name, counts] of Object.entries(previousManifest.counts || {})) {
      if (!selected.includes(name)) manifest.counts[name] = counts;
    }
    for (const [name, keys] of Object.entries(previousManifest.missing || {})) {
      if (!selected.includes(name)) manifest.missing[name] = keys;
    }
  }

  let totalWritten = 0;
  let totalCached = 0;
  let totalMissing = 0;

  for (const categoryName of selected) {
    const category = CATEGORIES[categoryName];
    const entries = Array.from(mappings.categories[categoryName].entries());
    const limited = flags.limit > 0 ? entries.slice(0, flags.limit) : entries;
    const outDir = path.join(config.assetsDir, category.dir);
    if (!flags.dryRun) fs.mkdirSync(outDir, { recursive: true });

    const counters = { total: limited.length, written: 0, cached: 0, missing: 0, bytes: 0 };
    const missing = [];
    const presentKeys = new Set();
    let processed = 0;

    await runPool(limited, flags.concurrency, async ([key, entry]) => {
      processed += 1;
      const fileKey = safeKey(key);
      const fileName = fileKey + '.webp';
      const outFile = path.join(outDir, fileName);
      const relative = category.dir + '/' + fileName;

      if (!entry.spec) {
        counters.missing += 1;
        missing.push(key);
        return;
      }

      if (!flags.force && fs.existsSync(outFile)) {
        counters.cached += 1;
        presentKeys.add(fileKey);
        manifest.assets[key] = relative;
        return;
      }

      try {
        const encoded = await encodeAsset(sharp, resolver, entry, categoryName, category.size);
        if (!flags.dryRun) fs.writeFileSync(outFile, encoded.buffer);
        counters.written += 1;
        counters.bytes += encoded.buffer.length;
        presentKeys.add(fileKey);
        manifest.assets[key] = relative;
        log(
          `${categoryName}/${fileKey} <- ${encoded.source} (${encoded.format} ${encoded.width}x${encoded.height}, ` +
            `${formatBytes(encoded.buffer.length)})`
        );
      } catch (error) {
        counters.missing += 1;
        missing.push(key);
        if (flags.verbose) console.warn(`  miss ${categoryName}/${key}: ${error.message}`);
      }
      if (processed % 100 === 0) {
        process.stdout.write(`  ${categoryName}: ${processed}/${limited.length}\r`);
      }
    });
    if (limited.length >= 100) process.stdout.write('\n');

    if (!flags.dryRun && flags.limit === 0) {
      pruneMissing(outDir, presentKeys);
    }

    manifest.counts[categoryName] = counters;
    if (missing.length) manifest.missing[categoryName] = missing.sort();
    totalWritten += counters.written;
    totalCached += counters.cached;
    totalMissing += counters.missing;
    console.log(
      `  ${categoryName.padEnd(10)} ${String(counters.written).padStart(4)} written ` +
        `${String(counters.cached).padStart(4)} cached ` +
        `${String(counters.missing).padStart(3)} missing  ` +
        `(${formatBytes(counters.bytes)})`
    );
  }

  for (const [name, category] of Object.entries(CATEGORIES)) {
    if (flags.dryRun) {
      manifest.fallbacks[name] = 'fallbacks/' + name + '.webp';
    }
  }

  if (!flags.dryRun) {
    const fallbackDir = path.join(config.assetsDir, 'fallbacks');
    const fallbacks = await writeFallbacks(sharp, fallbackDir, fs, path);
    for (const [name, file] of Object.entries(fallbacks)) {
      manifest.fallbacks[name] = 'fallbacks/' + file;
    }

    const tmp = manifestFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n');
    fs.renameSync(tmp, manifestFile);
  }

  console.log(
    `\nDone in ${((Date.now() - startedAt) / 1000).toFixed(1)}s: ` +
      `${totalWritten} written, ${totalCached} cached, ${totalMissing} missing`
  );
  if (totalMissing > 0) {
    console.log('Missing assets use generated fallbacks; see manifest.missing for the key list.');
  }
  if (!flags.dryRun) {
    console.log('Manifest: ' + path.join(config.assetsDir, 'asset-manifest.json'));
  }
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('Asset pipeline FAILED: ' + error.message);
      if (process.env.DEBUG) console.error(error.stack);
      process.exit(1);
    });
}

module.exports = { main, encodeAsset, safeKey, pruneMissing, CATEGORIES, ATLAS_CELL };
