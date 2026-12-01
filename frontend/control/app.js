/* Phase 2 control panel client.
   - Reads /api/goals, /health, /api/snapshot and /api/assets
   - Writes goals.json through POST /api/goals (server validates + broadcasts)
   - Live facts come from the same WebSocket payload the OBS overlay consumes */
(function () {
  'use strict';

  var SLIDE_COUNT = 6;
  var MAX_PLAN_CHARS = 600;
  var MAX_CHYRON_CHARS = 280;
  var MAX_CHYRON_ITEMS = 12;

  function byId(id) { return document.getElementById(id); }

  var nodes = {
    pillWatcher: byId('pill-watcher'),
    pillWatcherText: byId('pill-watcher-text'),
    pillTurn: byId('pill-turn'),
    pillViewers: byId('pill-viewers'),
    pillAssets: byId('pill-assets'),
    goalInput: byId('goal-input'),
    goalForm: byId('goal-form'),
    goalList: byId('goal-list'),
    goalCount: byId('goal-count'),
    goalEmpty: byId('goal-empty'),
    primaryCount: byId('primary-count'),
    save: byId('save'),
    revert: byId('revert'),
    saveState: byId('save-state'),
    chyronForm: byId('chyron-form'),
    chyronInput: byId('chyron-input'),
    chyronList: byId('chyron-list'),
    chyronCount: byId('chyron-count'),
    chyronEmpty: byId('chyron-empty'),
    pinGroup: byId('pin-group'),
    pause: byId('pause-rotation'),
    factLeader: byId('fact-leader'),
    factTurn: byId('fact-turn'),
    factCivics: byId('fact-civics'),
    factReligion: byId('fact-religion'),
    factGolden: byId('fact-golden'),
    factWrite: byId('fact-write'),
    assetSummary: byId('asset-summary'),
    footerState: byId('footer-state'),
    hsClients: byId('hs-clients'),
    hsTurn: byId('hs-turn'),
    hsWrite: byId('hs-write'),
    hsCampaign: byId('hs-campaign'),
    hsMissing: byId('hs-missing'),
    hsWatcher: byId('hs-watcher'),
  };

  function emptyGoals() {
    return {
      primaryPlan: '',
      shortTermCheck: '',
      strategicGoals: [],
      uiOverrides: { pinnedSlide: null, pauseRotation: false },
      manualChyron: [],
    };
  }

  var state = {
    goals: emptyGoals(),
    committedKey: '',
    saving: false,
    saveError: null,
    socket: null,
    reconnectMs: 1000,
    connectTimer: null,
    health: null,
    assets: null,
    payload: null,
    lastSavedAt: null,
  };

  /* ------------------------------------------------------------------ */
  /* small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function setText(node, value) {
    if (node) node.textContent = value === null || value === undefined ? '\u2014' : String(value);
  }

  function prettyKey(value, prefix) {
    var text = String(value || '');
    if (prefix && text.indexOf(prefix) === 0) text = text.slice(prefix.length);
    text = text.replace(/_/g, ' ').trim();
    if (!text) return '';
    return text.replace(/\b[a-z]/g, function (letter) { return letter.toUpperCase(); });
  }

  function timeAgo(iso) {
    if (!iso) return '\u2014';
    var then = Date.parse(iso);
    if (!Number.isFinite(then)) return '\u2014';
    var seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
    if (seconds < 5) return 'just now';
    if (seconds < 60) return seconds + 's ago';
    if (seconds < 3600) return Math.round(seconds / 60) + 'm ago';
    if (seconds < 86400) return Math.round(seconds / 3600) + 'h ago';
    return Math.round(seconds / 86400) + 'd ago';
  }

  function formatCount(value) {
    return Number(value || 0).toLocaleString('en-US');
  }

  /* ------------------------------------------------------------------ */
  /* editor state                                                        */
  /* ------------------------------------------------------------------ */

  /** Canonical form of a goals document, used for dirty-state comparison. */
  function goalsKey(goals) {
    return JSON.stringify({
      primaryPlan: String(goals.primaryPlan || '').trim(),
      shortTermCheck: String(goals.shortTermCheck || '').trim(),
      pinnedSlide: goals.uiOverrides && goals.uiOverrides.pinnedSlide ? goals.uiOverrides.pinnedSlide : null,
      pauseRotation: Boolean(goals.uiOverrides && goals.uiOverrides.pauseRotation),
      manualChyron: (goals.manualChyron || []).slice(),
    });
  }

  /** Read the editor controls back into a goals document. */
  function draftGoals() {
    var pinned = null;
    var active = nodes.pinGroup ? nodes.pinGroup.querySelector('button.active') : null;
    if (active && active.dataset.slide) pinned = Number(active.dataset.slide);
    return {
      primaryPlan: (state.goals.strategicGoals && state.goals.strategicGoals.length) ? state.goals.strategicGoals[0] : '',
      shortTermCheck: '',
      strategicGoals: (state.goals.strategicGoals || []).slice(),
      uiOverrides: {
        pinnedSlide: pinned,
        pauseRotation: Boolean(nodes.pause && nodes.pause.checked),
      },
      manualChyron: state.goals.manualChyron.slice(),
    };
  }

  function isDirty() {
    return goalsKey(draftGoals()) !== state.committedKey;
  }

  function setSaveState(kind, message) {
    if (!nodes.saveState) return;
    nodes.saveState.className = 'save-state' + (kind ? ' ' + kind : '');
    nodes.saveState.textContent = message;
  }

  function refreshDirty() {
    var dirty = isDirty();
    if (nodes.save) nodes.save.disabled = state.saving || !dirty;
    if (nodes.revert) nodes.revert.disabled = state.saving || !dirty;
    if (state.saving) setSaveState('dirty', 'Saving\u2026');
    else if (state.saveError) setSaveState('error', state.saveError);
    else if (dirty) setSaveState('dirty', 'Unsaved changes');
    else setSaveState('ok', state.lastSavedAt ? 'Saved ' + timeAgo(state.lastSavedAt) : 'In sync with server');
  }

  function updateCounters() { /* no-op: goal lengths shown per item */ }

  /** Push the committed goals document into every control. */
  function applyGoals(goals, options) {
    var incoming = goals && typeof goals === 'object' ? goals : emptyGoals();
    var merged = {
      primaryPlan: typeof incoming.primaryPlan === 'string' ? incoming.primaryPlan : '',
      shortTermCheck: '',
      strategicGoals: [],
      uiOverrides: {
        pinnedSlide: null,
        pauseRotation: false,
      },
      manualChyron: [],
    };
    if (incoming.uiOverrides && typeof incoming.uiOverrides === 'object') {
      var pinned = Number(incoming.uiOverrides.pinnedSlide);
      merged.uiOverrides.pinnedSlide =
        Number.isInteger(pinned) && pinned >= 1 && pinned <= SLIDE_COUNT ? pinned : null;
      merged.uiOverrides.pauseRotation = Boolean(incoming.uiOverrides.pauseRotation);
    }
    if (Array.isArray(incoming.strategicGoals)) {
      merged.strategicGoals = incoming.strategicGoals
        .map(function (item) { return String(item || '').trim(); })
        .filter(Boolean)
        .slice(0, 8);
    } else if (typeof incoming.primaryPlan === 'string' && incoming.primaryPlan.trim()) {
      merged.strategicGoals = [incoming.primaryPlan.trim()];
    }
    if (Array.isArray(incoming.manualChyron)) {
      merged.manualChyron = incoming.manualChyron
        .map(function (item) { return String(item || '').trim(); })
        .filter(Boolean)
        .slice(0, MAX_CHYRON_ITEMS);
    }

    state.goals = merged;
    state.committedKey = goalsKey(merged);

    if (nodes.pause) nodes.pause.checked = merged.uiOverrides.pauseRotation;
    renderGoalList();
    renderPins(merged.uiOverrides.pinnedSlide);
    renderChyron();
    updateCounters();
    if (options && options.savedAt) {
      state.lastSavedAt = options.savedAt;
    }
    refreshDirty();
  }

  function revert() {
    if (state.saving) return;
    applyGoals(state.goals);
    setSaveState('ok', 'Reverted to the saved version');
  }
  /* ------------------------------------------------------------------ */
  /* server writes                                                       */
  /* ------------------------------------------------------------------ */

  function save(reason) {
    if (state.saving) return;
    var draft = draftGoals();
    // The server caps lengths too; clamp here so the counters and the POST agree.
    draft.primaryPlan = draft.primaryPlan.slice(0, MAX_PLAN_CHARS);
    draft.shortTermCheck = draft.shortTermCheck.slice(0, MAX_PLAN_CHARS);

    state.saving = true;
    state.saveError = null;
    refreshDirty();
    setSaveState('dirty', reason === 'auto' ? 'Saving to overlay\u2026' : 'Saving\u2026');

    fetch('/api/goals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(draft),
    })
      .then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (body) {
          if (!response.ok || !body.ok) {
            throw new Error(body.error || 'Save failed (HTTP ' + response.status + ')');
          }
          return body;
        });
      })
      .then(function (body) {
        state.saving = false;
        state.saveError = null;
        applyGoals(body.goals, { savedAt: body.savedAt });
        refreshDirty();
        loadHealth();
      })
      .catch(function (error) {
        state.saving = false;
        // Keep the user's text: only the committed baseline stays untouched.
        state.saveError = 'Save failed: ' + error.message;
        refreshDirty();
      });
  }

  /* ------------------------------------------------------------------ */
  /* pinning + chyron                                                    */
  /* ------------------------------------------------------------------ */

  function renderPins(pinnedSlide) {
    if (!nodes.pinGroup) return;
    var buttons = nodes.pinGroup.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i += 1) {
      var slide = buttons[i].dataset.slide;
      var value = slide ? Number(slide) : null;
      buttons[i].classList.toggle('active', value === pinnedSlide);
      buttons[i].setAttribute('aria-pressed', value === pinnedSlide ? 'true' : 'false');
    }
  }

  function renderGoalList() {
    var items = (state.goals && state.goals.strategicGoals) ? state.goals.strategicGoals : [];
    setText(nodes.goalCount, items.length + (items.length === 1 ? ' item' : ' items'));
    if (nodes.goalEmpty) nodes.goalEmpty.style.display = items.length ? 'none' : '';
    if (!nodes.goalList) return;
    while (nodes.goalList.firstChild) nodes.goalList.removeChild(nodes.goalList.firstChild);
    for (var i = 0; i < items.length; i += 1) {
      var row = document.createElement('li');
      var text = document.createElement('span');
      text.textContent = items[i];
      row.appendChild(text);
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '\u00D7';
      remove.title = 'Remove goal';
      remove.setAttribute('aria-label', 'Remove goal');
      remove.dataset.index = String(i);
      row.appendChild(remove);
      nodes.goalList.appendChild(row);
    }
  }

  function addGoal(text) {
    var value = String(text || '').trim().slice(0, MAX_PLAN_CHARS);
    if (!value) return;
    if (!state.goals.strategicGoals) state.goals.strategicGoals = [];
    if (state.goals.strategicGoals.length >= 8) {
      setSaveState('error', 'Limited to 8 goals');
      return;
    }
    state.goals.strategicGoals = state.goals.strategicGoals.concat([value]);
    renderGoalList();
    save('auto');
  }

  function removeGoal(index) {
    var items = (state.goals.strategicGoals || []).slice();
    if (index < 0 || index >= items.length) return;
    items.splice(index, 1);
    state.goals.strategicGoals = items;
    renderGoalList();
    save('auto');
  }

  function renderChyron() {
    var items = state.goals.manualChyron || [];
    setText(nodes.chyronCount, items.length + (items.length === 1 ? ' item' : ' items'));
    if (nodes.chyronEmpty) nodes.chyronEmpty.style.display = items.length ? 'none' : '';
    if (!nodes.chyronList) return;

    while (nodes.chyronList.firstChild) nodes.chyronList.removeChild(nodes.chyronList.firstChild);
    for (var i = 0; i < items.length; i += 1) {
      var row = document.createElement('li');
      var text = document.createElement('span');
      text.textContent = items[i];
      row.appendChild(text);

      var remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '\u00D7';
      remove.title = 'Remove from chyron';
      remove.setAttribute('aria-label', 'Remove chyron item');
      remove.dataset.index = String(i);
      row.appendChild(remove);
      nodes.chyronList.appendChild(row);
    }
  }

  function addChyronItem(text) {
    var value = String(text || '').trim().slice(0, MAX_CHYRON_CHARS);
    if (!value) return;
    if (state.goals.manualChyron.length >= MAX_CHYRON_ITEMS) {
      setSaveState('error', 'Chyron is limited to ' + MAX_CHYRON_ITEMS + ' items');
      return;
    }
    state.goals.manualChyron = state.goals.manualChyron.concat([value]);
    renderChyron();
    save('auto');
  }

  function removeChyronItem(index) {
    var items = state.goals.manualChyron.slice();
    if (index < 0 || index >= items.length) return;
    items.splice(index, 1);
    state.goals.manualChyron = items;
    renderChyron();
    save('auto');
  }

  function setPinnedSlide(value) {
    var pinned = value === null ? null : Number(value);
    if (pinned !== null && (!Number.isInteger(pinned) || pinned < 1 || pinned > SLIDE_COUNT)) return;
    renderPins(pinned);
    save('auto');
  }

  /* ------------------------------------------------------------------ */
  /* live data                                                           */
  /* ------------------------------------------------------------------ */

  function setPill(node, text, kind) {
    if (!node) return;
    node.className = 'pill' + (kind ? ' ' + kind : '');
    var label = node.querySelector('span:last-child');
    if (label) label.textContent = text;
    else node.textContent = text;
  }

  function renderFacts() {
    var payload = state.payload;
    var snapshot = payload && payload.snapshot;
    var status = (payload && payload.status) || {};
    var health = state.health;

    if (!snapshot) {
      setText(nodes.factLeader, '\u2014');
      setText(nodes.factTurn, '\u2014');
      setText(nodes.factCivics, '\u2014');
      setText(nodes.factReligion, '\u2014');
      setText(nodes.factGolden, '\u2014');
      setText(nodes.factWrite, '\u2014');
      return;
    }

    var identity = snapshot.identity || {};
    var meta = snapshot.meta || {};
    var civics = snapshot.civics || {};
    var religion = snapshot.religion || {};
    var golden = (snapshot.economy && snapshot.economy.goldenAge) || {};

    setText(
      nodes.factLeader,
      [identity.leaderName, identity.civName].filter(Boolean).join(' \u00B7 ') || '\u2014'
    );
    setText(
      nodes.factTurn,
      (meta.turn === null || meta.turn === undefined ? '\u2014' : 'Turn ' + meta.turn) +
        (meta.yearText ? ' \u00B7 ' + meta.yearText : '')
    );

    var civicNames = (civics.categories || []).map(function (category) {
      return category.civicName;
    }).filter(Boolean);
    setText(nodes.factCivics, civicNames.length ? civicNames.join(' \u00B7 ') : '\u2014');
    if (civics.inAnarchy) {
      nodes.factCivics.className = 'alert';
      nodes.factCivics.textContent = 'Anarchy (' + (civics.anarchyTurns || 0) + ' turns)';
    } else {
      nodes.factCivics.className = '';
    }

    var religionName = religion.stateReligionName || prettyKey(religion.stateReligionKey, 'religion_');
    var badges = [];
    if (religion.ownsHolyCity) badges.push('holy city');
    if (religion.ownsShrine) badges.push('shrine');
    if (religion.isApResident) badges.push('AP resident');
    setText(
      nodes.factReligion,
      religionName ? religionName + (badges.length ? ' \u00B7 ' + badges.join(', ') : '') : 'None'
    );

    if (golden.isActive) {
      nodes.factGolden.className = 'gold';
      nodes.factGolden.textContent = 'Active \u2014 ' + (golden.turnsRemaining || 0) + ' turns left';
    } else {
      nodes.factGolden.className = '';
      setText(nodes.factGolden, 'Not active');
    }

    setText(nodes.factWrite, timeAgo(status.lastWriteAt || (health && health.watcher && health.watcher.lastWriteAt)));

    setPill(
      nodes.pillTurn,
      meta.turn === null || meta.turn === undefined ? 'Turn \u2014' : 'Turn ' + meta.turn,
      'online'
    );
    var clients = status.clients !== undefined ? status.clients : health && health.clients;
    setPill(
      nodes.pillViewers,
      (clients || 0) + ((clients === 1) ? ' overlay' : ' overlays'),
      clients > 0 ? 'online' : ''
    );
  }

  function renderWatcherPill() {
    var health = state.health;
    var watcher = health && health.watcher;
    var online = Boolean(state.payload && state.payload.snapshot);
    if (!health) {
      setPill(nodes.pillWatcher, 'server offline', '');
      setText(nodes.pillWatcherText, 'server offline');
      return;
    }
    if (online) {
      setPill(nodes.pillWatcher, 'live', 'online');
      setText(nodes.pillWatcherText, 'live');
      if (nodes.footerState) {
        nodes.footerState.textContent =
          'Polling ' + (watcher && watcher.file ? watcher.file : 'gamestate.json') +
          (watcher && watcher.lastWriteAt ? ' \u00B7 last write ' + timeAgo(watcher.lastWriteAt) : '');
      }
      return;
    }
    setPill(nodes.pillWatcher, 'waiting for game', 'waiting');
    setText(nodes.pillWatcherText, 'waiting for game');
    if (nodes.footerState) {
      nodes.footerState.textContent =
        'Server up; waiting for gamestate.json' +
        (watcher && watcher.lastError ? ' (' + watcher.lastError + ')' : '');
    }
  }

  function renderAssets() {
    var info = state.assets;
    var pill = nodes.pillAssets;
    if (!info) {
      if (pill) { pill.className = 'pill'; setText(pill.querySelector('span:last-child') || pill, 'assets \u2014'); }
      if (nodes.assetSummary) {
        nodes.assetSummary.className = 'asset-summary muted';
        nodes.assetSummary.textContent = 'Asset status unavailable.';
      }
      return;
    }
    if (!info.available) {
      if (pill) { pill.className = 'pill waiting'; setText(pill.querySelector('span:last-child') || pill, 'no assets'); }
      if (nodes.assetSummary) {
        nodes.assetSummary.className = 'asset-summary';
        nodes.assetSummary.textContent =
          'No manifest yet. Run "node tools/build-assets.js" to generate icons and fallbacks.';
      }
      return;
    }

    if (pill) {
      pill.className = 'pill' + (info.missing > 0 ? ' waiting' : ' online');
      setText(pill.querySelector('span:last-child') || pill, formatCount(info.assets) + ' assets');
    }
    if (!nodes.assetSummary) return;
    nodes.assetSummary.className = 'asset-summary';

    var counts = info.counts || {};
    var parts = [];
    Object.keys(counts).forEach(function (name) {
      var entry = counts[name] || {};
      if (entry.written || entry.cached) parts.push(name + ' ' + formatCount((entry.written || 0) + (entry.cached || 0)));
    });

    nodes.assetSummary.textContent =
      formatCount(info.assets) + ' icons, ' +
      (info.missing > 0 ? formatCount(info.missing) + ' using fallbacks' : 'no fallbacks needed') +
      ' \u00B7 generated ' + timeAgo(info.generatedAt) +
      (parts.length ? ' \u00B7 ' + parts.join(', ') : '');
  }

  function renderHealthStrip() {
    var health = state.health;
    var payload = state.payload;
    var snapshot = payload && payload.snapshot;
    var status = (payload && payload.status) || {};
    var assets = state.assets;

    var clients = (status.clients !== undefined) ? status.clients : (health && health.clients);
    clients = clients || 0;
    setText(nodes.hsClients, clients + (clients === 1 ? ' client' : ' clients'));
    if (nodes.hsClients) nodes.hsClients.className = 'health-value ' + (clients > 0 ? 'ok' : 'warn');

    var turn = status.lastTurn;
    if (turn === null || turn === undefined) turn = (snapshot && snapshot.meta) ? snapshot.meta.turn : null;
    setText(nodes.hsTurn, turn === null || turn === undefined ? '\u2014' : 'Turn ' + turn);

    var lastWrite = status.lastWriteAt || (health && health.watcher && health.watcher.lastWriteAt);
    setText(nodes.hsWrite, timeAgo(lastWrite));

    var campaign = (snapshot && snapshot.meta) ? snapshot.meta.campaignId : null;
    setText(nodes.hsCampaign, campaign || '\u2014');

    var missing = assets ? (assets.missing || 0) : null;
    setText(nodes.hsMissing, missing === null ? '\u2014' : (missing + ' missing'));
    if (nodes.hsMissing) nodes.hsMissing.className = 'health-value ' + (missing === 0 ? 'ok' : (missing > 0 ? 'warn' : ''));

    var watcherStatus = (health && health.watcher) ? health.watcher.status : 'offline';
    setText(nodes.hsWatcher, watcherStatus);
    if (nodes.hsWatcher) nodes.hsWatcher.className = 'health-value ' + (watcherStatus === 'watching' ? 'ok' : 'warn');
  }

  function loadHealth() {
    return fetch('/health', { cache: 'no-store' })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (body) { state.health = body; renderWatcherPill(); renderFacts(); renderHealthStrip(); })
      .catch(function () { state.health = null; renderWatcherPill(); });
  }

  function loadAssets() {
    return fetch('/api/assets', { cache: 'no-store' })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (body) { state.assets = body; renderAssets(); renderHealthStrip(); })
      .catch(function () { state.assets = null; renderAssets(); });
  }

  function loadGoals(initial) {
    return fetch('/api/goals', { cache: 'no-store' })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (body) {
        if (!body || !body.ok) throw new Error('goals unavailable');
        // Never clobber unsaved edits with a background refresh.
        if (!initial && isDirty()) return;
        applyGoals(body.goals, { savedAt: body.savedAt || null });
        state.saveError = null;
        refreshDirty();
      })
      .catch(function (error) {
        if (initial) {
          state.saveError = 'Could not load goals: ' + error.message;
          refreshDirty();
        }
      });
  }

  function loadSnapshot() {
    return fetch('/api/snapshot', { cache: 'no-store' })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (body) {
        if (!body) return;
        state.payload = body;
        renderFacts();
        renderWatcherPill();
        renderHealthStrip();
      })
      .catch(function () { /* the WebSocket will retry */ });
  }

  /* ------------------------------------------------------------------ */
  /* live socket (instant overlay feedback)                              */
  /* ------------------------------------------------------------------ */

  function handlePayload(payload) {
    if (!payload) return;
    if (payload.type === 'snapshot' || payload.type === 'waiting') {
      state.payload = payload;
      renderFacts();
      renderWatcherPill();
      renderHealthStrip();
      if (payload.type === 'snapshot' && payload.goals && !isDirty() && !state.saving) {
        // Another operator (or the game) changed goals: follow along.
        var incoming = goalsKey(payload.goals);
        if (incoming !== state.committedKey) {
          applyGoals(payload.goals);
        }
      }
    }
  }

  function scheduleReconnect() {
    setTimeout(connect, state.reconnectMs);
    state.reconnectMs = Math.min(15000, state.reconnectMs * 2);
  }

  function connect() {
    if (state.socket && state.socket.readyState <= 1) return;
    var scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    var socket;
    try {
      socket = new WebSocket(scheme + '//' + window.location.host + '/ws');
    } catch (error) {
      scheduleReconnect();
      return;
    }
    state.socket = socket;
    state.connectTimer = setTimeout(function () {
      if (socket.readyState === WebSocket.CONNECTING) socket.close();
    }, 8000);

    socket.onopen = function () {
      clearTimeout(state.connectTimer);
      state.reconnectMs = 1000;
      loadSnapshot();
      loadHealth();
    };
    socket.onmessage = function (event) {
      var payload;
      try { payload = JSON.parse(event.data); } catch (error) { return; }
      handlePayload(payload);
    };
    socket.onclose = function () {
      clearTimeout(state.connectTimer);
      state.socket = null;
      scheduleReconnect();
    };
    socket.onerror = function () { /* onclose drives the retry */ };
  }

  /* ------------------------------------------------------------------ */
  /* wiring                                                              */
  /* ------------------------------------------------------------------ */

  function onEditorInput() {
    state.saveError = null;
    updateCounters();
    refreshDirty();
  }


  if (nodes.save) {
    nodes.save.addEventListener('click', function () { save('manual'); });
  }
  if (nodes.revert) {
    nodes.revert.addEventListener('click', revert);
  }

  if (nodes.goalForm) {
    nodes.goalForm.addEventListener('submit', function (event) {
      event.preventDefault();
      if (!nodes.goalInput) return;
      var value = nodes.goalInput.value;
      nodes.goalInput.value = '';
      addGoal(value);
    });
  }
  if (nodes.goalList) {
    nodes.goalList.addEventListener('click', function (event) {
      var button = event.target.closest('button');
      if (!button || button.dataset.index === undefined) return;
      removeGoal(Number(button.dataset.index));
    });
  }

  if (nodes.pinGroup) {
    nodes.pinGroup.addEventListener('click', function (event) {
      var button = event.target.closest('button');
      if (!button || !nodes.pinGroup.contains(button)) return;
      setPinnedSlide(button.dataset.slide === '' ? null : button.dataset.slide);
    });
  }

  if (nodes.pause) {
    nodes.pause.addEventListener('change', function () {
      refreshDirty();
      save('auto');
    });
  }

  if (nodes.chyronForm) {
    nodes.chyronForm.addEventListener('submit', function (event) {
      event.preventDefault();
      if (!nodes.chyronInput) return;
      var value = nodes.chyronInput.value;
      nodes.chyronInput.value = '';
      addChyronItem(value);
    });
  }

  if (nodes.chyronList) {
    nodes.chyronList.addEventListener('click', function (event) {
      var button = event.target.closest('button');
      if (!button || button.dataset.index === undefined) return;
      removeChyronItem(Number(button.dataset.index));
    });
  }

  document.addEventListener('keydown', function (event) {
    var target = event.target;
    var inChyronInput = target === nodes.chyronInput;

    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      if (isDirty() || nodes.chyronInput === target) {
        // Ctrl+Enter in the chyron box adds an item; elsewhere it saves.
        if (inChyronInput) return;
        event.preventDefault();
        save('manual');
      }
      return;
    }

    if (event.key === 'Escape') {
      if (inChyronInput) {
        nodes.chyronInput.value = '';
        nodes.chyronInput.blur();
        return;
      }
      if (isDirty()) {
        event.preventDefault();
        revert();
      }
    }
  });

  // Re-render relative timestamps every 15s without refetching anything.
  setInterval(function () {
    if (!isDirty()) refreshDirty();
    renderFacts();
  }, 15000);

  // Safety net if the WebSocket never connects (proxy, OBS browser quirks).
  setInterval(function () {
    if (!state.socket || state.socket.readyState > 1) loadSnapshot();
    loadHealth();
  }, 5000);

  /* ------------------------------------------------------------------ */
  /* boot                                                                */
  /* ------------------------------------------------------------------ */

  applyGoals(emptyGoals());
  setSaveState('', 'Loading\u2026');
  renderWatcherPill();
  renderAssets();

  Promise.all([loadGoals(true), loadSnapshot(), loadHealth(), loadAssets()])
    .then(function () {
      if (!state.health) setPill(nodes.pillWatcher, 'server offline', '');
      connect();
    })
    .catch(function () {
      connect();
    });
})();
