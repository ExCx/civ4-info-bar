'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { resolveConfig, usage } = require('./config');
const { PollingWatcher } = require('./watcher');
const { createHub } = require('./websocket');
const { buildPayload, stablePayloadKey } = require('./payload');
const { readGoals, normalizeGoals, writeGoals } = require('./goals');
const { AssetIndex } = require('./assets');
const { applySnapshot, applyEvents, isValidEvents, defaultHistory } = require('./history');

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

const MAX_BODY_BYTES = 64 * 1024;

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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error('Request body is too large');
        error.status = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        reject(Object.assign(new Error('Empty request body'), { status: 400 }));
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(Object.assign(new Error('Request body is not valid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function main() {
  const config = resolveConfig();
  if (config.help) {
    console.log(usage());
    return;
  }

  const startAt = Date.now();
  const assets = new AssetIndex(config.assetManifestFile);

  function saveGoals(goals, reason) {
    writeGoals(config.goalsFile, goals);
    state.goals = goals;
    state.goalsSavedAt = new Date().toISOString();
    broadcast(reason || 'goals updated');
    return goals;
  }

  const HISTORY_STATE_FILE = path.join(config.dataDir, 'history-state.json');

  function loadPersistedHistory(state) {
    try {
      const raw = fs.readFileSync(HISTORY_STATE_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.campaignId) state.campaignId = parsed.campaignId;
      if (typeof parsed.lastTurn === 'number') state.lastTurn = parsed.lastTurn;
      if (parsed.history && typeof parsed.history === 'object') state.history = parsed.history;
      if (Array.isArray(parsed.chronicle)) state.chronicle = parsed.chronicle;
      if (parsed.warLedgerEnemy && typeof parsed.warLedgerEnemy === 'object') state.warLedgerEnemy = parsed.warLedgerEnemy;
      if (typeof parsed.lastEventsMtimeMs === 'number') state.lastEventsMtimeMs = parsed.lastEventsMtimeMs;
      if (!state.history || !state.history.sparklines) state.history = defaultHistory();
    } catch (error) {
      // No persisted state yet; start fresh.
    }
  }

  function savePersistedHistory(state) {
    try {
      fs.writeFileSync(HISTORY_STATE_FILE, JSON.stringify({
        campaignId: state.campaignId,
        lastTurn: state.lastTurn,
        history: state.history,
        chronicle: state.chronicle,
        warLedgerEnemy: state.warLedgerEnemy,
        lastEventsMtimeMs: state.lastEventsMtimeMs,
      }) + '\n');
    } catch (error) {
      // Best-effort; never block.
    }
  }

  const state = {
    snapshot: null,
    goals: null,
    assetUrls: {},
    assetFallbacks: {},
    campaignId: null,
    lastTurn: null,
    lastEventsMtimeMs: null,
    pendingEvents: null,
    warLedgerEnemy: {},
    history: defaultHistory(),
    chronicle: [],
    lastWriteAt: null,
    lastBroadcastAt: null,
    goalsSavedAt: null,
    watcherState: 'idle',
    clients: 0,
    currentKey: null,
  };

  loadPersistedHistory(state);

  function refreshAssets() {
    const manifest = assets.load();
    state.assetUrls = assets.enrich(state.snapshot);
    state.assetFallbacks = {};
    for (const name of Object.keys((manifest && manifest.fallbacks) || {})) {
      const url = assets.fallbackUrl(name);
      if (url) state.assetFallbacks[name] = url;
    }
  }

  function broadcast(reason) {
    state.lastBroadcastAt = new Date().toISOString();
    state.currentKey = stablePayloadKey(state);
    hub.broadcast(JSON.stringify(buildPayload(state)));
    if (reason) console.log('[broadcast] %s (%d clients)', reason, hub.clients.size);
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch (error) {
      res.writeHead(400);
      res.end('Bad request');
      return;
    }

    try {
      if (url.pathname === '/') {
        res.writeHead(302, { Location: '/overlay' });
        res.end();
        return;
      }
      if (url.pathname === '/health') {
        const assetStatus = assets.status();
        json(res, 200, {
          ok: true,
          uptimeSec: Math.round((Date.now() - startAt) / 1000),
          dataDir: config.dataDir,
          watcher: watcher.state(),
          clients: state.clients,
          lastBroadcastAt: state.lastBroadcastAt,
          goalsSavedAt: state.goalsSavedAt,
          assets: {
            available: assetStatus.available,
            generatedAt: assetStatus.generatedAt || null,
            assets: assetStatus.assets || 0,
            missing: assetStatus.missing || 0,
            error: assetStatus.error || null,
          },
        });
        return;
      }
      if (url.pathname === '/api/snapshot') {
        json(res, 200, buildPayload(state));
        return;
      }
      if (url.pathname === '/api/assets') {
        json(res, 200, { ok: true, ...assets.status() });
        return;
      }

      if (url.pathname === '/api/slide/pin' && req.method === 'POST') {
        // Accept { slide: 0..6 } in body, or path-style /api/slide/pin/:id
        let slide = null;
        try {
          const body = await readJsonBody(req);
          if (body && body.slide !== undefined) slide = body.slide;
        } catch (error) {
          // allow empty body
        }
        const goals = state.goals || readGoals(config.goalsFile) || {
          primaryPlan: '', shortTermCheck: '', strategicGoals: [],
          uiOverrides: { pinnedSlide: null, pauseRotation: false, advanceNonce: 0 },
          manualChyron: [],
        };
        const g = JSON.parse(JSON.stringify(goals));
        if (!g.uiOverrides) g.uiOverrides = {};
        if (slide === null || slide === 0 || slide === 'auto' || slide === 'none') {
          g.uiOverrides.pinnedSlide = null;
        } else {
          const n = Number(slide);
          if (!Number.isInteger(n) || n < 1 || n > 6) {
            json(res, 400, { ok: false, error: 'slide must be 1-6 or 0 for auto' });
            return;
          }
          g.uiOverrides.pinnedSlide = n;
        }
        const saved = saveGoals(g, 'slide pinned');
        json(res, 200, { ok: true, pinnedSlide: saved.uiOverrides.pinnedSlide });
        return;
      }

      // Path-style: /api/slide/pin/:id
      const pinMatch = url.pathname.match(/^\/api\/slide\/pin\/(.+)$/);
      if (pinMatch && req.method === 'POST') {
        const raw = decodeURIComponent(pinMatch[1]);
        const slide = (raw === 'auto' || raw === 'none' || raw === '0') ? 0 : Number(raw);
        const goals = state.goals || readGoals(config.goalsFile) || {
          primaryPlan: '', shortTermCheck: '', strategicGoals: [],
          uiOverrides: { pinnedSlide: null, pauseRotation: false, advanceNonce: 0 },
          manualChyron: [],
        };
        const g = JSON.parse(JSON.stringify(goals));
        if (!g.uiOverrides) g.uiOverrides = {};
        if (slide === 0) {
          g.uiOverrides.pinnedSlide = null;
        } else {
          if (!Number.isInteger(slide) || slide < 1 || slide > 6) {
            json(res, 400, { ok: false, error: 'slide must be 1-6 or auto' });
            return;
          }
          g.uiOverrides.pinnedSlide = slide;
        }
        const saved = saveGoals(g, 'slide pinned');
        json(res, 200, { ok: true, pinnedSlide: saved.uiOverrides.pinnedSlide });
        return;
      }

      if (url.pathname === '/api/slide/next' && req.method === 'POST') {
        const goals = state.goals || readGoals(config.goalsFile) || {
          primaryPlan: '', shortTermCheck: '', strategicGoals: [],
          uiOverrides: { pinnedSlide: null, pauseRotation: false, advanceNonce: 0 },
          manualChyron: [],
        };
        const g = JSON.parse(JSON.stringify(goals));
        if (!g.uiOverrides) g.uiOverrides = {};
        g.uiOverrides.pinnedSlide = null;
        g.uiOverrides.pauseRotation = false;
        g.uiOverrides.advanceNonce = (Number(g.uiOverrides.advanceNonce) || 0) + 1;
        const saved = saveGoals(g, 'slide advanced');
        json(res, 200, { ok: true, advanceNonce: saved.uiOverrides.advanceNonce });
        return;
      }

      if (url.pathname === '/api/rotation/toggle' && req.method === 'POST') {
        const goals = state.goals || readGoals(config.goalsFile) || {
          primaryPlan: '', shortTermCheck: '', strategicGoals: [],
          uiOverrides: { pinnedSlide: null, pauseRotation: false, advanceNonce: 0 },
          manualChyron: [],
        };
        const g = JSON.parse(JSON.stringify(goals));
        if (!g.uiOverrides) g.uiOverrides = {};
        g.uiOverrides.pauseRotation = !g.uiOverrides.pauseRotation;
        const saved = saveGoals(g, 'rotation toggled');
        json(res, 200, { ok: true, pauseRotation: saved.uiOverrides.pauseRotation });
        return;
      }

      if (url.pathname === '/api/goals' && req.method === 'GET') {
        json(res, 200, {
          ok: true,
          goals: state.goals || readGoals(config.goalsFile) || null,
          file: config.goalsFile,
          savedAt: state.goalsSavedAt,
        });
        return;
      }
      if (url.pathname === '/api/goals' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const normalized = normalizeGoals(body);
        if (normalized.error) {
          json(res, 400, { ok: false, error: normalized.error });
          return;
        }
        writeGoals(config.goalsFile, normalized.goals);
        state.goals = normalized.goals;
        state.goalsSavedAt = new Date().toISOString();
        broadcast('goals saved');
        json(res, 200, { ok: true, goals: normalized.goals, savedAt: state.goalsSavedAt });
        return;
      }
      if (url.pathname === '/api/goals') {
        json(res, 405, { ok: false, error: 'Use GET or POST' });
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
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error('[http] %s %s: %s', req.method, url.pathname, error.message);
      if (!res.headersSent) json(res, status, { ok: false, error: error.message });
      else res.end();
    }
  });

  const hub = createHub(server, '/ws');
  hub.on('connection', (client) => {
    state.clients = hub.clients.size;
    refreshAssets();
    const payload = state.snapshot
      ? buildPayload(state)
      : {
          type: 'waiting',
          message: 'Waiting for gamestate.json from Civ IV...',
          watcher: watcher.state(),
          assetFallbacks: state.assetFallbacks,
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
    const res = applySnapshot(state, snapshot, null, config.dataDir);
    // events.json written just before a campaign switch was detected.
    if (state.pendingEvents) {
      const pending = state.pendingEvents;
      state.pendingEvents = null;
      ingestEvents(pending.events, pending.mtimeMs);
    }
    savePersistedHistory(state);
    refreshAssets();
    const key = stablePayloadKey(state);
    if (key === state.currentKey) return;
    broadcast('snapshot');
    const metaData = snapshot.meta || {};
    const identity = snapshot.identity || {};
    console.log(
      '[snapshot] turn=%s year=%s leader=%s size=%d%s',
      metaData.turn,
      metaData.yearText,
      identity.leaderName,
      meta.size,
      res.reloaded ? ' (reload trim)' : (res.campaignChanged ? ' (new campaign)' : '')
    );
  });

  // events.json is flushed by the exporter on both BeginActivePlayerTurn and
  // EndPlayerTurn, each time with a fresh buffer. Watch it on its own so every
  // flush is applied exactly once (deduped by mtime, persisted across restarts).
  const eventsWatcher = new PollingWatcher({
    file: path.join(config.dataDir, 'events.json'),
    intervalMs: config.pollMs,
    debounceMs: config.debounceMs,
    validate: isValidEvents,
    invalidMessage: 'incomplete events.json',
  });

  function ingestEvents(events, mtimeMs) {
    if (mtimeMs && mtimeMs === state.lastEventsMtimeMs) return false;
    const res = applyEvents(state, events);
    if (!res.applied) {
      if (res.reason === 'campaign mismatch') state.pendingEvents = { events, mtimeMs };
      return false;
    }
    state.lastEventsMtimeMs = mtimeMs || null;
    return true;
  }

  eventsWatcher.on('snapshot', (events, meta) => {
    if (!ingestEvents(events, meta.mtimeMs)) return;
    savePersistedHistory(state);
    const key = stablePayloadKey(state);
    if (key === state.currentKey) return;
    if (state.snapshot) broadcast('events');
  });

  watcher.start();
  eventsWatcher.start();

  server.listen(config.port, config.host, () => {
    console.log('Civ IV Info Bar companion server (Phase 2)');
    console.log('  overlay : http://localhost:%d/overlay', config.port);
    console.log('  control : http://localhost:%d/control', config.port);
    console.log('  socket  : ws://localhost:%d/ws', config.port);
    console.log('  health  : http://localhost:%d/health', config.port);
    console.log('  data    : %s (poll %dms, debounce %dms)', config.dataDir, config.pollMs, config.debounceMs);
    const assetStatus = assets.status();
    if (assetStatus.available) {
      console.log('  assets  : %d icons (%s)', assetStatus.assets, assetStatus.generatedAt || 'unknown');
    } else {
      console.log('  assets  : none yet - run node tools/build-assets.js');
    }
  });

  let shuttingDown = false;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('Shutting down...');
    watcher.stop();
    eventsWatcher.stop();
    hub.closeAll();
    server.close(() => process.exit(0));
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
