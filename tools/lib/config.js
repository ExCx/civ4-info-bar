'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ENV_PATH = path.join(REPO_ROOT, '.env');
const DEFAULT_ASSETS_DIR = path.join(REPO_ROOT, 'frontend', 'assets');

function loadEnv(file = ENV_PATH) {
  const values = {};
  if (!fs.existsSync(file)) return values;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const at = line.indexOf('=');
    const key = line.slice(0, at).trim();
    let value = line.slice(at + 1).trim();
    if (value.length >= 2 && value[0] === value[value.length - 1] && ['"', "'"].includes(value[0])) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

/** Game install + output locations, all sourced from .env (never hardcoded). */
function resolveToolConfig(argv = process.argv.slice(2), env = loadEnv()) {
  const flags = parseArgs(argv);
  const and2 = env.AND2_MOD_DIR;
  const civ4 = env.CIV4_INSTALL_ROOT;

  const assetsDir = path.resolve(
    flags.assetsDir || env.ASSETS_DIR || DEFAULT_ASSETS_DIR
  );

  // Highest priority first. Art0.FPK lives in the vanilla Assets folder.
  const tiers = [];
  if (and2) tiers.push({ id: 'and2', label: 'A New Dawn', dir: path.join(and2, 'Assets') });
  if (civ4) {
    tiers.push({ id: 'bts', label: 'Beyond the Sword', dir: path.join(civ4, 'Beyond the Sword', 'Assets') });
    tiers.push({ id: 'warlords', label: 'Warlords', dir: path.join(civ4, 'Warlords', 'Assets') });
    tiers.push({ id: 'vanilla', label: 'Civilization IV', dir: path.join(civ4, 'Assets') });
  }

  return { flags, env, repoRoot: REPO_ROOT, assetsDir, tiers, and2, civ4 };
}

function parseArgs(argv) {
  const flags = {
    dryRun: false,
    force: false,
    verbose: false,
    live: false,
    only: null,
    limit: 0,
    concurrency: 8,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run' || arg === '--dry') flags.dryRun = true;
    else if (arg === '--force') flags.force = true;
    else if (arg === '--verbose' || arg === '-v') flags.verbose = true;
    else if (arg === '--live') flags.live = true;
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg.startsWith('--only=')) flags.only = splitList(arg.slice('--only='.length));
    else if (arg === '--only') flags.only = splitList(argv[++i]);
    else if (arg.startsWith('--limit=')) flags.limit = toInt(arg.slice('--limit='.length));
    else if (arg === '--limit') flags.limit = toInt(argv[++i]);
    else if (arg.startsWith('--concurrency=')) flags.concurrency = Math.max(1, toInt(arg.slice('--concurrency='.length)));
    else if (arg.startsWith('--assets-dir=')) flags.assetsDir = arg.slice('--assets-dir='.length);
    else throw new Error('Unknown option: ' + arg);
  }
  return flags;
}

function splitList(value) {
  if (!value) return null;
  const list = String(value)
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return list.length ? list : null;
}

function toInt(value) {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function usage() {
  return [
    'Usage: node tools/build-assets.js [options]',
    '',
    'Options:',
    '  --dry-run             Resolve and decode every asset, but write nothing',
    '  --only=<list>         Comma-separated categories: leaders,units,tech,buildings,civics,religions',
    '  --limit=<n>           Maximum assets per category (0 = all)',
    '  --force               Re-encode assets even when the .webp already exists',
    '  --concurrency=<n>     Parallel encode jobs (default 8)',
    '  --assets-dir=<path>   Output root (default frontend/assets)',
    '  --verbose, -v         Log every resolved source and output',
    '  --help, -h            Show this help',
  ].join('\n');
}

module.exports = { loadEnv, resolveToolConfig, parseArgs, usage, REPO_ROOT, ENV_PATH, DEFAULT_ASSETS_DIR };
