'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { resolveConfig, usage } = require('./config');
const { PollingWatcher } = require('./watcher');
const { createHub } = require('./websocket');
const { buildPayload, stablePayloadKey, readGoals } = require('./payload');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function safeResolve(root, relative) {
  const target = path.resolve(root, '.' + path.sep + relative);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return target;
}

function serveFile(res, root, relative) {
  const file = safeResolve(root, relative);
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found: ' + relative);
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(file).pipe(res);
}

function main() {
  const config = resolveConfig();
  if (config.help) {
    console.log(usage());
    return;
  }

  const startAt = Date.now();
  const state = {
    snapshot: null,
    goals: null,
    history: { sparklines: {}, warLedger: [] },
    chronicle: [],
    lastWriteAt: null,
    lastBroadcastAt: null,
    watcherState: 'idle',
    clients: 0,
    currentKey: null,
  };

  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch (error) {
      res.writeHead(400);
      res.end('Bad request');
      return;
    }

    if (url.pathname === '/') {
      res.writeHead(302, { Location: '/overlay' });
      res.end();
      return;
    }
    if (url.pathname === '/health') {
      json(res, 200, {
        ok: true,
        uptimeSec: Math.round((Date.now() - startAt) / 1000),
        dataDir: config.dataDir,
        watcher: watcher.state(),
        clients: state.clients,
        lastBroadcastAt: state.lastBroadcastAt,
      });
      return;
    }
    if (url.pathname === '/api/snapshot') {
      json(res, 200, buildPayload(state));
      return;
    }
    if (url.pathname === '/overlay' || url.pathname === '/overlay/') {
      serveFile(res, config.overlayDir, 'index.html');
      return;
    }
    if (url.pathname.startsWith('/overlay/')) {
      serveFile(res, config.overlayDir, url.pathname.slice('/overlay/'.length));
      return;
    }
    // Aliases for pages cached before asset URLs were made absolute.
    if (url.pathname === '/app.js' || url.pathname === '/styles.css') {
      serveFile(res, config.overlayDir, url.pathname.slice(1));
      return;
    }
    if (url.pathname === '/control' || url.pathname === '/control/') {
      serveFile(res, config.controlDir, 'index.html');
      return;
    }
    if (url.pathname.startsWith('/control/')) {
      serveFile(res, config.controlDir, url.pathname.slice('/control/'.length));
      return;
    }
    if (url.pathname.startsWith('/assets/')) {
      serveFile(res, config.assetsDir, url.pathname.slice('/assets/'.length));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  const hub = createHub(server, '/ws');
  hub.on('connection', (client) => {
    state.clients = hub.clients.size;
    const payload = state.snapshot
      ? buildPayload(state)
      : {
          type: 'waiting',
          message: 'Waiting for gamestate.json from Civ IV...',
          watcher: watcher.state(),
        };
    client.send(JSON.stringify(payload));
    console.log('[ws] client connected (%d total)', hub.clients.size);
    client.on('close', () => {
      state.clients = hub.clients.size;
      console.log('[ws] client disconnected (%d total)', hub.clients.size);
    });
  });
  hub.startHeartbeat();

  const watcher = new PollingWatcher({
    file: config.gamestateFile,
    intervalMs: config.pollMs,
    debounceMs: config.debounceMs,
  });

  watcher.on('snapshot', (snapshot, meta) => {
    state.snapshot = snapshot;
    state.goals = readGoals(config.goalsFile);
    state.watcherState = watcher.status;
    state.lastWriteAt = meta.mtimeMs ? new Date(meta.mtimeMs).toISOString() : null;
    const key = stablePayloadKey(state);
    if (key === state.currentKey) return;
    state.currentKey = key;
    state.lastBroadcastAt = new Date().toISOString();
    hub.broadcast(JSON.stringify(buildPayload(state)));
    const metaData = snapshot.meta || {};
    const identity = snapshot.identity || {};
    console.log(
      '[snapshot] turn=%s year=%s leader=%s size=%d',
      metaData.turn,
      metaData.yearText,
      identity.leaderName,
      meta.size
    );
  });

  watcher.start();

  server.listen(config.port, config.host, () => {
    console.log('Civ IV Info Bar companion server (Phase 1)');
    console.log('  overlay : http://localhost:%d/overlay', config.port);
    console.log('  control : http://localhost:%d/control', config.port);
    console.log('  socket  : ws://localhost:%d/ws', config.port);
    console.log('  health  : http://localhost:%d/health', config.port);
    console.log('  data    : %s (poll %dms, debounce %dms)', config.dataDir, config.pollMs, config.debounceMs);
  });

  let shuttingDown = false;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('Shutting down...');
    watcher.stop();
    hub.closeAll();
    server.close(() => process.exit(0));
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
