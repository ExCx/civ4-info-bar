'use strict';

const fs = require('node:fs');

/**
 * Resolves XML keys (leader_ataturk, civic_despotism, ...) to /assets URLs via
 * the manifest produced by tools/build-assets.js. Missing keys fall back to the
 * generated category icon so the overlay never renders a broken image.
 */

const KEY_PREFIX_FALLBACKS = [
  ['leader_', 'leader'],
  ['unit_', 'unit'],
  ['tech_', 'tech'],
  ['building_', 'building'],
  ['civic_', 'civic'],
  ['religion_', 'religion'],
];

function fallbackCategory(key) {
  const normalized = String(key || '').toLowerCase();
  for (const [prefix, category] of KEY_PREFIX_FALLBACKS) {
    if (normalized.startsWith(prefix)) return category;
  }
  return null;
}

class AssetIndex {
  constructor(manifestFile) {
    this.file = manifestFile;
    this.mtimeMs = -1;
    this.manifest = null;
    this.lastError = null;
  }

  load() {
    let stats;
    try {
      stats = fs.statSync(this.file);
    } catch (error) {
      if (this.manifest) {
        this.manifest = null;
        this.mtimeMs = -1;
      }
      this.lastError = 'manifest missing: ' + this.file;
      return null;
    }
    if (this.manifest && stats.mtimeMs === this.mtimeMs) return this.manifest;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || !parsed.assets) {
        throw new Error('manifest has no assets map');
      }
      this.manifest = parsed;
      this.mtimeMs = stats.mtimeMs;
      this.lastError = null;
    } catch (error) {
      this.manifest = null;
      this.lastError = 'unreadable manifest: ' + error.message;
    }
    return this.manifest;
  }

  assetUrl(relative) {
    if (!relative) return null;
    return '/assets/' + String(relative).replace(/^\/+/, '');
  }

  fallbackUrl(category) {
    const manifest = this.load();
    if (!manifest || !category) return null;
    const relative = (manifest.fallbacks || {})[category];
    return relative ? this.assetUrl(relative) : null;
  }

  urlFor(key) {
    const manifest = this.load();
    if (!manifest) return null;
    const relative = (manifest.assets || {})[String(key).toLowerCase()];
    if (relative) return this.assetUrl(relative);
    return this.fallbackUrl(fallbackCategory(key));
  }

  /** All asset keys referenced by the current snapshot (kept deliberately small). */
  keysFor(snapshot) {
    const keys = new Set();
    if (!snapshot || typeof snapshot !== 'object') return keys;
    const identity = snapshot.identity || {};
    if (identity.leaderKey) keys.add(identity.leaderKey);

    const diplomacy = snapshot.diplomacy || {};
    for (const rival of diplomacy.rivals || []) {
      if (rival && rival.leaderKey) keys.add(rival.leaderKey);
    }

    const civics = snapshot.civics || {};
    for (const category of civics.categories || []) {
      if (category && category.civicKey) keys.add(category.civicKey);
    }

    const religion = snapshot.religion || {};
    if (religion.stateReligionKey) keys.add(religion.stateReligionKey);

    const tech = snapshot.tech || {};
    if (tech.current && tech.current.techKey) keys.add(tech.current.techKey);
    for (const recent of tech.recentCompleted || []) {
      const key = typeof recent === 'string' ? recent : recent && recent.techKey;
      if (key) keys.add(key);
    }

    const cities = snapshot.cities || {};
    for (const city of cities.featured || []) {
      if (city && city.buildKey) keys.add(city.buildKey);
    }

    const military = snapshot.military || {};
    for (const unit of military.topUnits || []) {
      if (unit && unit.unitKey) keys.add(unit.unitKey);
    }

    return keys;
  }

  enrich(snapshot) {
    const urls = {};
    for (const key of this.keysFor(snapshot)) {
      const url = this.urlFor(key);
      if (url) urls[key] = url;
    }
    return urls;
  }

  status() {
    const manifest = this.load();
    if (!manifest) {
      return { available: false, file: this.file, error: this.lastError };
    }
    return {
      available: true,
      file: this.file,
      generatedAt: manifest.generatedAt || null,
      counts: manifest.counts || {},
      missing: Object.keys(manifest.missing || {}).reduce(
        (total, category) => total + (manifest.missing[category] || []).length,
        0
      ),
      assets: Object.keys(manifest.assets || {}).length,
      fallbacks: manifest.fallbacks || {},
      source: manifest.source || null,
    };
  }
}

module.exports = { AssetIndex, fallbackCategory };
