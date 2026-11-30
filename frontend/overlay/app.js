/* Phase 1 overlay client. Consumes the merged WebSocket payload from the
   companion server. Phase 2/3 sections are intentionally placeholders. */
(function () {
  'use strict';

  function byId(id) { return document.getElementById(id); }

  var nodes = {
    bar: byId('bar'),
    leader: byId('leader-name'),
    civ: byId('civ-name'),
    portraitInitial: byId('portrait-initial'),
    eraBadge: byId('era-badge'),
    traits: byId('traits'),
    settings: byId('settings'),
    turn: byId('turn-label'),
    year: byId('year-label'),
    statusDot: byId('status-dot'),
    statusText: byId('status-text'),
    chyronTrack: byId('chyron-track'),
    chyronMain: byId('chyron-main'),
    progressFill: byId('progress-fill'),
    stageLabel: byId('stage-label'),
  };

  var state = { socket: null, reconnectMs: 1000, payload: null, chyronKey: '', connectTimer: null };

  window.addEventListener('error', function () {
    setStatus('offline', 'script error');
  });

  function setText(node, value) {
    if (!node) return;
    if (value === null || value === undefined || value === '') {
      node.textContent = '\u2014';
      return;
    }
    node.textContent = String(value);
  }

  function setStatus(kind, label) {
    if (nodes.statusDot) {
      nodes.statusDot.className = 'status-dot';
      if (kind === 'online') nodes.statusDot.classList.add('online');
      if (kind === 'waiting') nodes.statusDot.classList.add('waiting');
    }
    setText(nodes.statusText, label);
  }

  function renderIdentity(snapshot) {
    var identity = snapshot.identity || {};
    var meta = snapshot.meta || {};

    setText(nodes.leader, identity.leaderName);
    setText(nodes.civ, identity.civName);
    setText(nodes.portraitInitial, (identity.leaderName || '?').charAt(0));
    setText(nodes.eraBadge, (identity.eraKey || '').replace(/^era_/, ''));
    setText(nodes.turn, 'Turn ' + (meta.turn === undefined ? '\u2014' : meta.turn));
    setText(nodes.year, meta.yearText || '\u2014');

    if (nodes.traits) {
      while (nodes.traits.firstChild) nodes.traits.removeChild(nodes.traits.firstChild);
      var traits = identity.traits || [];
      for (var i = 0; i < traits.length; i += 1) {
        var chip = document.createElement('span');
        chip.className = 'trait-chip';
        chip.textContent = String(traits[i]).replace(/^trait_/, '');
        nodes.traits.appendChild(chip);
      }
      if (traits.length === 0) nodes.traits.textContent = '\u2014';
    }

    var bits = [identity.difficulty, identity.gameSpeed, identity.mapScript];
    var options = identity.gameOptions || [];
    if (options.length > 0) bits.push(options.join(', '));
    var valid = [];
    for (var j = 0; j < bits.length; j += 1) {
      if (bits[j]) valid.push(bits[j]);
    }
    setText(nodes.settings, valid.join(' | '));

    if (nodes.bar && identity.civColorHex) {
      nodes.bar.style.setProperty('--civ-color', identity.civColorHex);
    }
  }

  function renderChyron(payload) {
    var chronicle = payload.chronicle || [];
    var parts = [];
    for (var i = 0; i < chronicle.length && i < 25; i += 1) {
      var event = chronicle[i];
      if (event && event.headline) parts.push(String(event.headline));
    }
    if (parts.length === 0) {
      parts.push('CIV IV INFO BAR \u00B7 PHASE 1 PIPELINE ONLINE');
      parts.push('Awaiting chronicle events (Phase 4)');
    }
    var key = parts.join('|');
    if (key === state.chyronKey || !nodes.chyronTrack) return;
    state.chyronKey = key;

    while (nodes.chyronTrack.firstChild) nodes.chyronTrack.removeChild(nodes.chyronTrack.firstChild);
    // Two identical halves make translateX(-50%) loop seamlessly.
    for (var copy = 0; copy < 2; copy += 1) {
      for (var p = 0; p < parts.length; p += 1) {
        var span = document.createElement('span');
        span.className = 'chyron-item';
        span.textContent = parts[p] + '   \u00B7   ';
        nodes.chyronTrack.appendChild(span);
      }
    }
    nodes.chyronTrack.style.animation = 'none';
    void nodes.chyronTrack.offsetWidth;
    nodes.chyronTrack.style.animation = '';
  }

  function render(payload) {
    state.payload = payload;
    if (payload.snapshot) renderIdentity(payload.snapshot);
    renderChyron(payload);
    setText(nodes.progressFill, '');
    if (nodes.progressFill) nodes.progressFill.style.width = '0%';
    setText(nodes.stageLabel, 'SLIDE 01 / 06');
  }

  function handle(raw) {
    var payload;
    try { payload = JSON.parse(raw); } catch (error) { return; }
    if (payload.type === 'waiting') {
      setStatus('waiting', 'no data yet');
      return;
    }
    if (payload.type !== 'snapshot') return;
    render(payload);
    setStatus('online', 'live');
  }

  function scheduleReconnect() {
    setTimeout(connect, state.reconnectMs);
    state.reconnectMs = Math.min(10000, state.reconnectMs * 2);
  }

  function connect() {
    var scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    var socket;
    try {
      socket = new WebSocket(scheme + '//' + window.location.host + '/ws');
    } catch (error) {
      scheduleReconnect();
      return;
    }
    state.socket = socket;
    // If a handshake never completes, force a reconnect instead of hanging
    // forever in the "connecting" state.
    state.connectTimer = setTimeout(function () {
      if (socket.readyState === WebSocket.CONNECTING) socket.close();
    }, 8000);
    socket.onopen = function () {
      clearTimeout(state.connectTimer);
      state.reconnectMs = 1000;
      setStatus('online', 'live');
    };
    socket.onmessage = function (event) { handle(event.data); };
    socket.onclose = function () {
      clearTimeout(state.connectTimer);
      setStatus('offline', 'reconnecting');
      scheduleReconnect();
    };
    socket.onerror = function () { /* onclose performs the reconnect */ };
  }

  setStatus('offline', 'connecting');
  connect();
})();
