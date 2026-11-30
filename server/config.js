'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const ENV_PATH = path.join(REPO_ROOT, '.env');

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

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg : arg.slice(0, eq);
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (['--data-dir', '--port', '--host', '--interval', '--debounce'].includes(key)) {
      out[key.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
    } else {
      throw new Error('Unknown option: ' + arg);
    }
  }
  return out;
}

function toInt(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function resolveConfig(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const env = loadEnv();

  const dataDir = path.resolve(
    args.dataDir || env.LIVE_DATA_DIR || path.join(REPO_ROOT, 'mocks')
  );
  const port = toInt(args.port || env.SERVER_PORT, 3400, 1, 65535);
  const host = args.host || env.SERVER_HOST || '0.0.0.0';
  const pollMs = toInt(args.interval || env.WATCH_POLL_INTERVAL_MS, 500, 50, 5000);
  const debounceMs = toInt(args.debounce || env.WATCH_DEBOUNCE_MS, 200, 0, 1000);

  return {
    help: Boolean(args.help),
    env,
    dataDir,
    gamestateFile: path.join(dataDir, 'gamestate.json'),
    goalsFile: path.join(dataDir, 'goals.json'),
    port,
    host,
    pollMs,
    debounceMs,
    frontendRoot: path.join(REPO_ROOT, 'frontend'),
    overlayDir: path.join(REPO_ROOT, 'frontend', 'overlay'),
    controlDir: path.join(REPO_ROOT, 'frontend', 'control'),
    assetsDir: path.join(REPO_ROOT, 'frontend', 'assets'),
    assetManifestFile: path.join(REPO_ROOT, 'frontend', 'assets', 'asset-manifest.json'),
  };
}

function usage() {
  return [
    'Usage: node index.js [options]',
    '  --data-dir <path>   Directory containing gamestate.json (overrides LIVE_DATA_DIR)',
    '  --port <number>     HTTP/WebSocket port (overrides SERVER_PORT)',
    '  --host <address>    Bind address (overrides SERVER_HOST)',
    '  --interval <ms>     Poll interval (overrides WATCH_POLL_INTERVAL_MS)',
    '  --debounce <ms>     Debounce window (overrides WATCH_DEBOUNCE_MS)',
    '  -h, --help          Show this help',
  ].join('\n');
}

module.exports = { loadEnv, parseArgs, resolveConfig, usage, REPO_ROOT, ENV_PATH };
