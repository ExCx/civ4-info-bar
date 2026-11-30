'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { XMLParser } = require('fast-xml-parser');
const { parseButtonSpec } = require('./button');

/**
 * Maps XML <Type> keys to their <Button> art path.
 *
 * Civ IV splits this across two layers:
 *   - LeaderHeadInfo / UnitInfo / BuildingInfo carry an ArtDefineTag.
 *   - Civ4ArtDefines_*.xml then maps that ArtDefineTag to a <Button>.
 *   - CivicInfo / ReligionInfo / TechInfo carry <Button> directly.
 *   - UnitInfo is special: the art define lives on the first <UnitMeshGroup>
 *     (EarlyArtDefineTag), not on a top-level ArtDefineTag.
 *
 * Every tier is parsed low -> high priority so AND2 silently overrides BTS.
 */

const INFO_FILES = [
  'CIV4LeaderHeadInfos.xml',
  'CIV4UnitInfos.xml',
  'CIV4BuildingInfos.xml',
  'CIV4CivicInfos.xml',
  'CIV4ReligionInfo.xml',
  'CIV4TechInfos.xml',
  'CIV4ArtDefines_Leaderhead.xml',
  'CIV4ArtDefines_Unit.xml',
  'CIV4ArtDefines_Building.xml',
];

const ART_FILES = {
  leader: 'CIV4ArtDefines_Leaderhead.xml',
  unit: 'CIV4ArtDefines_Unit.xml',
  building: 'CIV4ArtDefines_Building.xml',
};

const ROOTS = {
  Civ4LeaderHeadInfos: 'leaderheadInfos',
  Civ4UnitInfos: 'unitInfos',
  Civ4BuildingInfos: 'buildingInfos',
  Civ4CivicInfos: 'civicInfos',
  Civ4ReligionInfo: 'religionInfos',
  Civ4TechInfos: 'techInfos',
};

// All three art-define files share the <Civ4ArtDefines> root; the inner array
// tag is what distinguishes them.
const ART_ROOT_TAGS = {
  LeaderheadArtInfo: 'artLeader',
  UnitArtInfo: 'artUnit',
  BuildingArtInfo: 'artBuilding',
};

const BASE_FILE_KINDS = {
  'civ4leaderheadinfos.xml': 'leaderheadInfos',
  'civ4unitinfos.xml': 'unitInfos',
  'civ4buildinginfos.xml': 'buildingInfos',
  'civ4civicinfos.xml': 'civicInfos',
  'civ4religioninfo.xml': 'religionInfos',
  'civ4techinfos.xml': 'techInfos',
  'civ4artdefines_leaderhead.xml': 'artLeader',
  'civ4artdefines_unit.xml': 'artUnit',
  'civ4artdefines_building.xml': 'artBuilding',
};

const ARRAY_TAGS = new Set([
  'LeaderHeadInfo',
  'UnitInfo',
  'BuildingInfo',
  'CivicInfo',
  'ReligionInfo',
  'TechInfo',
  'CivicOptionInfo',
  'LeaderheadArtInfo',
  'UnitArtInfo',
  'BuildingArtInfo',
  'UnitMeshGroup',
]);

const parser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) => ARRAY_TAGS.has(name),
});

function walk(node, visitor) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visitor);
    return;
  }
  visitor(node);
  for (const value of Object.values(node)) walk(value, visitor);
}

/** Collect every array/object stored under `tag`, regardless of nesting. */
function collectByTag(node, tag, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectByTag(item, tag, out);
    return out;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === tag) {
      if (Array.isArray(value)) out.push(...value);
      else if (value && typeof value === 'object') out.push(value);
    } else {
      collectByTag(value, tag, out);
    }
  }
  return out;
}

function text(node, key) {
  if (!node || typeof node !== 'object') return '';
  const value = node[key];
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  // fast-xml-parser represents <Tag/> as an empty string.
  return '';
}

/** Read a small head sample so we can classify a file without parsing it. */
function readHead(file, bytes = 16384) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(bytes);
      const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
      return buffer.toString('utf8', 0, read).replace(/^\uFEFF/, '');
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    return '';
  }
}

/** Detect which Civ4 XML root a file declares, cheaply and safely. */
function detectRoot(file) {
  const head = readHead(file);
  const match = /<\s*(Civ4[A-Za-z0-9_]+)/.exec(head);
  return match ? match[1] : null;
}

/**
 * Classify both the fixed game XML files and arbitrary modular files.
 * @returns {string|null} one of the ROOTS / ART_ROOT_TAGS kinds
 */
function detectKind(file) {
  const base = path.basename(file).toLowerCase();
  if (BASE_FILE_KINDS[base]) return BASE_FILE_KINDS[base];
  const head = readHead(file);
  const rootMatch = /<\s*(Civ4[A-Za-z0-9_]+)/.exec(head);
  if (!rootMatch) return null;
  const root = rootMatch[1];
  if (ROOTS[root]) return ROOTS[root];
  if (root === 'Civ4ArtDefines') {
    for (const [tag, kind] of Object.entries(ART_ROOT_TAGS)) {
      if (new RegExp('<' + tag + '\\b').test(head)) return kind;
    }
  }
  return null;
}

function walkFiles(dir, depth = 0) {
  if (depth > 8) return [];
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    return [];
  }
  const files = [];
  for (const name of names) {
    const full = path.join(dir, name);
    let stats;
    try {
      stats = fs.statSync(full);
    } catch (error) {
      continue;
    }
    if (stats.isDirectory()) files.push(...walkFiles(full, depth + 1));
    else if (stats.isFile() && name.toLowerCase().endsWith('.xml')) files.push(full);
  }
  return files;
}

function findByName(dir, wanted) {
  const wantedLower = new Set(wanted.map((name) => name.toLowerCase()));
  return walkFiles(dir).filter((file) => wantedLower.has(path.basename(file).toLowerCase()));
}

/**
 * Build the layered Type -> button map.
 * @param {{tiers: Array<{id:string,label?:string,dir:string}>}} options
 */
function buildMappings(options) {
  const tiers = options.tiers || [];
  const data = {
    leaderheadInfos: new Map(),
    unitInfos: new Map(),
    buildingInfos: new Map(),
    civicInfos: new Map(),
    religionInfos: new Map(),
    techInfos: new Map(),
    artLeader: new Map(),
    artUnit: new Map(),
    artBuilding: new Map(),
    files: [],
    warnings: [],
  };

  // Lowest priority first so higher tiers overwrite.
  const ordered = [...tiers].reverse();

  for (const tier of ordered) {
    const xmlDir = path.join(tier.dir, 'XML');
    const moduleDir = path.join(tier.dir, 'Modules');
    const files = findByName(xmlDir, INFO_FILES);

    // Modular XML can add new units/leaders anywhere under Assets/Modules.
    for (const file of walkFiles(moduleDir)) {
      if (detectKind(file)) files.push(file);
    }

    files.sort();
    for (const file of files) {
      parseFile(file, tier, data);
    }
  }

  return resolveMappings(data);
}

function parseFile(file, tier, data) {
  const key = detectKind(file);
  if (!key) return;

  let parsed;
  try {
    parsed = parser.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    data.warnings.push('unreadable XML ' + file + ': ' + error.message);
    return;
  }
  data.files.push({ file, tier: tier.id, kind: key });

  if (key === 'artLeader') {
    for (const entry of collectByTag(parsed, 'LeaderheadArtInfo')) {
      const type = text(entry, 'Type');
      if (type) data.artLeader.set(type, entry);
    }
    return;
  }
  if (key === 'artUnit') {
    for (const entry of collectByTag(parsed, 'UnitArtInfo')) {
      const type = text(entry, 'Type');
      if (type) data.artUnit.set(type, entry);
    }
    return;
  }
  if (key === 'artBuilding') {
    for (const entry of collectByTag(parsed, 'BuildingArtInfo')) {
      const type = text(entry, 'Type');
      if (type) data.artBuilding.set(type, entry);
    }
    return;
  }
  if (key === 'leaderheadInfos') {
    for (const entry of collectByTag(parsed, 'LeaderHeadInfo')) {
      const type = text(entry, 'Type');
      if (type) data.leaderheadInfos.set(type, entry);
    }
    return;
  }
  if (key === 'unitInfos') {
    for (const entry of collectByTag(parsed, 'UnitInfo')) {
      const type = text(entry, 'Type');
      if (type) data.unitInfos.set(type, entry);
    }
    return;
  }
  if (key === 'buildingInfos') {
    for (const entry of collectByTag(parsed, 'BuildingInfo')) {
      const type = text(entry, 'Type');
      if (type) data.buildingInfos.set(type, entry);
    }
    return;
  }
  if (key === 'civicInfos') {
    for (const entry of collectByTag(parsed, 'CivicInfo')) {
      const type = text(entry, 'Type');
      if (type) data.civicInfos.set(type, entry);
    }
    return;
  }
  if (key === 'religionInfos') {
    for (const entry of collectByTag(parsed, 'ReligionInfo')) {
      const type = text(entry, 'Type');
      if (type) data.religionInfos.set(type, entry);
    }
    return;
  }
  if (key === 'techInfos') {
    for (const entry of collectByTag(parsed, 'TechInfo')) {
      const type = text(entry, 'Type');
      if (type) data.techInfos.set(type, entry);
    }
  }
}

function buttonOf(entry) {
  return text(entry, 'Button');
}

function resolveMappings(data) {
  const categories = {
    leaders: new Map(),
    units: new Map(),
    buildings: new Map(),
    civics: new Map(),
    religions: new Map(),
    tech: new Map(),
  };
  const missingArtDefine = { leaders: [], units: [], buildings: [] };

  for (const [type, entry] of data.leaderheadInfos) {
    const artDefine = text(entry, 'ArtDefineTag') || 'ART_DEF_LEADER_' + type.replace(/^LEADER_/, '');
    const art = data.artLeader.get(artDefine);
    const button = art ? buttonOf(art) : '';
    categories.leaders.set(type.toLowerCase(), {
      type,
      artDefine,
      button,
      spec: parseButtonSpec(button),
    });
    if (!art) missingArtDefine.leaders.push(artDefine);
  }

  for (const [type, entry] of data.unitInfos) {
    // Unit art is defined per unit-combo group; the first EarlyArtDefineTag is
    // the base era art (and therefore the button the game shows).
    let artDefine = '';
    const groups = collectByTag(entry, 'UnitMeshGroup');
    for (const group of groups) {
      const early = text(group, 'EarlyArtDefineTag');
      if (early) {
        artDefine = early;
        break;
      }
    }
    if (!artDefine) artDefine = text(entry, 'ArtDefineTag');
    if (!artDefine) artDefine = 'ART_DEF_UNIT_' + type.replace(/^UNIT_/, '');
    const art = data.artUnit.get(artDefine);
    const button = art ? buttonOf(art) : '';
    categories.units.set(type.toLowerCase(), {
      type,
      artDefine,
      button,
      spec: parseButtonSpec(button),
    });
    if (!art) missingArtDefine.units.push(artDefine);
  }

  for (const [type, entry] of data.buildingInfos) {
    const artDefine = text(entry, 'ArtDefineTag') || 'ART_DEF_BUILDING_' + type.replace(/^BUILDING_/, '');
    const art = data.artBuilding.get(artDefine);
    const button = (art ? buttonOf(art) : '') || buttonOf(entry);
    categories.buildings.set(type.toLowerCase(), {
      type,
      artDefine,
      button,
      spec: parseButtonSpec(button),
    });
    if (!art) missingArtDefine.buildings.push(artDefine);
  }

  for (const [type, entry] of data.civicInfos) {
    const button = buttonOf(entry);
    categories.civics.set(type.toLowerCase(), { type, button, spec: parseButtonSpec(button) });
  }
  for (const [type, entry] of data.religionInfos) {
    const button = buttonOf(entry);
    categories.religions.set(type.toLowerCase(), { type, button, spec: parseButtonSpec(button) });
  }
  for (const [type, entry] of data.techInfos) {
    const button = buttonOf(entry);
    categories.tech.set(type.toLowerCase(), { type, button, spec: parseButtonSpec(button) });
  }

  return {
    categories,
    files: data.files,
    warnings: data.warnings,
    missingArtDefine,
    counts: {
      leaders: categories.leaders.size,
      units: categories.units.size,
      buildings: categories.buildings.size,
      civics: categories.civics.size,
      religions: categories.religions.size,
      tech: categories.tech.size,
    },
  };
}

module.exports = {
  buildMappings,
  collectByTag,
  detectRoot,
  detectKind,
  parseButtonSpec,
  ROOTS,
};
