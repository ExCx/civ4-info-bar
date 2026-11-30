/* Phase 2 overlay client: persistent Left Anchor (identity, 8 civics,
   state religion, strategic goal) plus the Phase 3 right-stage shell.
   Consumes the merged WebSocket payload from the companion server. */
(function () {
  'use strict';

  function byId(id) { return document.getElementById(id); }

  var nodes = {
    bar: byId('bar'),
    leader: byId('leader-name'),
    civ: byId('civ-name'),
    portrait: byId('leader-portrait'),
    portraitInitial: byId('portrait-initial'),
    eraName: byId('era-name'),
    traits: byId('traits'),
    settings: byId('settings'),
    turn: byId('turn-label'),
    year: byId('year-label'),
    statusDot: byId('status-dot'),
    statusText: byId('status-text'),
    civicsPanel: byId('civics-panel'),
    civicsGrid: byId('civics-grid'),
    religionBlock: byId('religion-block'),
    religionIcon: byId('religion-icon'),
    religionBadges: byId('religion-badges'),
    religionName: byId('religion-name'),
    goalPanel: byId('goal-panel'),
    goalPrimary: byId('goal-primary'),
    goalShort: byId('goal-short'),
    chyronTrack: byId('chyron-track'),
    progressFill: byId('progress-fill'),
    stageLabel: byId('stage-label'),
  };

  var state = {
    socket: null,
    reconnectMs: 1000,
    payload: null,
    chyronKey: '',
    civicKey: '',
    connectTimer: null,
  };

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

  function assetUrl(payload, key, fallbackName) {
    if (key && payload.assets && payload.assets[key]) return payload.assets[key];
    if (fallbackName && payload.assetFallbacks && payload.assetFallbacks[fallbackName]) {
      return payload.assetFallbacks[fallbackName];
    }
    return null;
  }

  /** Show an icon, or hide it so the surrounding placeholder/fallback shows. */
  function setImage(img, url) {
    if (!img) return;
    if (!url) {
      img.style.visibility = 'hidden';
      img.removeAttribute('src');
      return;
    }
    img.onerror = function () {
      img.style.visibility = 'hidden';
      img.removeAttribute('src');
    };
    img.style.visibility = 'visible';
    img.src = url;
  }

  function pretty(value, prefix) {
    var text = String(value || '');
    if (prefix && text.indexOf(prefix) === 0) text = text.slice(prefix.length);
    text = text.replace(/_/g, ' ').trim();
    if (!text) return '\u2014';
    return text.replace(/\b[a-z]/g, function (letter) { return letter.toUpperCase(); });
  }

  /** The era badge is only ~78px wide, so show its first word ("DAWN"). */
  function eraBadgeLabel(key) {
    var words = String(key || '').replace(/^era_/, '').replace(/_/g, ' ').trim();
    if (!words) return '\u2014';
    return words.split(' ')[0].toUpperCase();
  }

  function renderIdentity(snapshot, payload) {
    var identity = snapshot.identity || {};
    var meta = snapshot.meta || {};

    setText(nodes.leader, identity.leaderName || 'Unknown leader');
    setText(nodes.civ, identity.civName);
    setText(nodes.portraitInitial, (identity.leaderName || '?').charAt(0).toUpperCase());
    setText(nodes.eraName, eraBadgeLabel(identity.eraKey));
    if (nodes.eraName) {
      nodes.eraName.title = 'Era: ' + pretty(identity.eraKey, 'era_');
    }

    var portraitUrl = assetUrl(payload, identity.leaderKey, 'leader');
    setImage(nodes.portrait, portraitUrl);
    if (nodes.portrait) {
      nodes.portrait.title = portraitUrl
        ? (identity.leaderName || 'Leader') + ' of ' + (identity.civName || 'unknown civ')
        : identity.leaderName || 'Leader';
    }

    if (nodes.traits) {
      while (nodes.traits.firstChild) nodes.traits.removeChild(nodes.traits.firstChild);
      var traits = identity.traits || [];
      for (var i = 0; i < traits.length; i += 1) {
        var chip = document.createElement('span');
        chip.className = 'trait-chip';
        var label = pretty(traits[i], 'trait_');
        chip.textContent = label;
        chip.title = label;
        nodes.traits.appendChild(chip);
      }
      if (traits.length === 0) nodes.traits.textContent = '\u2014';
    }

    // Map script keys arrive as AND_Earth2; make them human readable.
    var mapLabel = String(identity.mapScript || '').replace(/_/g, ' ').trim();
    var bits = [identity.difficulty, identity.gameSpeed, mapLabel];
    var valid = [];
    for (var j = 0; j < bits.length; j += 1) {
      if (bits[j]) valid.push(bits[j]);
    }
    if (nodes.settings) {
      nodes.settings.textContent = valid.join('  |  ');
      nodes.settings.title = valid.join(' | ');
    }

    if (nodes.bar && identity.civColorHex) {
      nodes.bar.style.setProperty('--civ-color', identity.civColorHex);
    }
  }

  function civicCell(category, payload) {
    var cell = document.createElement('div');
    cell.className = 'civic';

    var icon = document.createElement('img');
    icon.className = 'civic-icon';
    icon.alt = '';
    icon.width = 24;
    icon.height = 24;
    var civicKey = category && category.civicKey;
    setImage(icon, assetUrl(payload, civicKey, 'civic'));
    cell.appendChild(icon);

    var text = document.createElement('div');
    text.className = 'civic-text';

    var categoryLabel = document.createElement('span');
    categoryLabel.className = 'civic-category';
    categoryLabel.textContent = category && category.categoryName
      ? category.categoryName
      : pretty(category && category.categoryKey, 'civicoption_');
    text.appendChild(categoryLabel);

    var name = document.createElement('span');
    name.className = 'civic-name';
    name.textContent = category && category.civicName ? category.civicName : '\u2014';
    text.appendChild(name);

    cell.appendChild(text);
    cell.title = categoryLabel.textContent + ': ' + name.textContent;
    return cell;
  }

  function renderCivics(snapshot, payload) {
    var civics = snapshot.civics || {};
    var categories = civics.categories || [];
    var goldenAge = (snapshot.economy && snapshot.economy.goldenAge) || {};

    if (nodes.civicsPanel) {
      nodes.civicsPanel.classList.toggle('anarchy', Boolean(civics.inAnarchy));
      nodes.civicsPanel.classList.toggle('golden-age', Boolean(goldenAge.isActive));
      var title = [];
      if (civics.inAnarchy) title.push('Anarchy: ' + (civics.anarchyTurns || 0) + ' turns');
      if (goldenAge.isActive) title.push('Golden Age: ' + (goldenAge.turnsRemaining || 0) + ' turns left');
      nodes.civicsPanel.title = title.join(' | ');
    }

    var signature = JSON.stringify([
      categories.map(function (category) {
        return [
          category.categoryKey,
          category.civicName,
          category.civicKey,
          payload.assets ? payload.assets[category.civicKey] || null : null,
        ];
      }),
      Boolean(civics.inAnarchy),
    ]);
    if (signature === state.civicKey) return;
    state.civicKey = signature;

    if (!nodes.civicsGrid) return;
    while (nodes.civicsGrid.firstChild) nodes.civicsGrid.removeChild(nodes.civicsGrid.firstChild);

    var list = categories.slice(0, 8);
    while (list.length < 8) list.push(null);
    for (var i = 0; i < list.length; i += 1) {
      var cell = civicCell(list[i], payload);
      if (civics.inAnarchy && list[i]) cell.classList.add('anarchy');
      nodes.civicsGrid.appendChild(cell);
    }
  }

  function renderReligion(snapshot, payload) {
    var religion = snapshot.religion || {};
    var key = religion.stateReligionKey;
    var badges = [];

    if (religion.ownsHolyCity) badges.push({ code: 'H', cls: 'holy', title: 'Owns the holy city' });
    if (religion.ownsShrine) badges.push({ code: 'S', cls: 'shrine', title: 'Owns the shrine' });
    if (religion.isApResident) badges.push({ code: 'AP', cls: 'ap', title: 'Apostolic Palace resident' });

    var hasReligion = Boolean(key);
    if (nodes.religionBlock) {
      nodes.religionBlock.classList.toggle('empty', !hasReligion && badges.length === 0);
      nodes.religionBlock.title = hasReligion
        ? (religion.stateReligionName || pretty(key, 'religion_')) +
          (badges.length ? ' (' + badges.map(function (badge) { return badge.title; }).join(', ') + ')' : '')
        : 'No state religion';
    }

    setImage(nodes.religionIcon, assetUrl(payload, key, 'religion'));

    if (nodes.religionName) {
      nodes.religionName.textContent = hasReligion ? '' : 'NONE';
    }

    if (!nodes.religionBadges) return;
    while (nodes.religionBadges.firstChild) nodes.religionBadges.removeChild(nodes.religionBadges.firstChild);
    for (var i = 0; i < badges.length; i += 1) {
      var badge = document.createElement('span');
      badge.className = 'religion-badge ' + badges[i].cls;
      badge.textContent = badges[i].code;
      badge.title = badges[i].title;
      nodes.religionBadges.appendChild(badge);
    }
  }

  function renderGoals(payload) {
    var goals = payload.goals || {};
    var primary = typeof goals.primaryPlan === 'string' ? goals.primaryPlan.trim() : '';

    if (nodes.goalPrimary) {
      nodes.goalPrimary.textContent = primary || 'No strategy set \u2014 open /control to add one.';
      nodes.goalPrimary.classList.toggle('empty', !primary);
    }
    if (nodes.goalPanel) {
      nodes.goalPanel.title = primary || 'Strategic goal is empty';
    }
  }

  function renderChyron(payload) {
    var goals = payload.goals || {};
    var manual = Array.isArray(goals.manualChyron) ? goals.manualChyron : [];
    var parts = [];

    if (manual.length > 0) {
      for (var m = 0; m < manual.length; m += 1) {
        if (manual[m]) parts.push({ text: String(manual[m]), highlight: true });
      }
    } else {
      var chronicle = payload.chronicle || [];
      for (var i = 0; i < chronicle.length && i < 25; i += 1) {
        var event = chronicle[i];
        if (event && event.headline) parts.push({ text: String(event.headline), highlight: Boolean(event.isCurrentTurn) });
      }
    }
    if (parts.length === 0) {
      parts.push({ text: 'CIV IV INFO BAR \u00B7 LEFT ANCHOR ONLINE', highlight: false });
      parts.push({ text: 'Strategic goals update live from /control', highlight: false });
    }

    var key = JSON.stringify(parts);
    if (key === state.chyronKey || !nodes.chyronTrack) return;
    state.chyronKey = key;

    while (nodes.chyronTrack.firstChild) nodes.chyronTrack.removeChild(nodes.chyronTrack.firstChild);
    // Two identical halves make translateX(-50%) loop seamlessly.
    for (var copy = 0; copy < 2; copy += 1) {
      for (var p = 0; p < parts.length; p += 1) {
        var span = document.createElement('span');
        span.className = 'chyron-item' + (parts[p].highlight ? ' highlight' : '');
        span.textContent = parts[p].text + '   \u00B7   ';
        nodes.chyronTrack.appendChild(span);
      }
    }

    // 45-55 px/sec target, independent of the number of items.
    var half = nodes.chyronTrack.scrollWidth / 2;
    if (half > 0) {
      nodes.chyronTrack.style.animationDuration = Math.max(18, half / 50).toFixed(2) + 's';
    }
    nodes.chyronTrack.style.animation = 'none';
    void nodes.chyronTrack.offsetWidth;
    nodes.chyronTrack.style.animation = '';
  }

  function render(payload) {
    state.payload = payload;
    if (payload.snapshot) {
      renderIdentity(payload.snapshot, payload);
      renderCivics(payload.snapshot, payload);
      renderReligion(payload.snapshot, payload);
    }
    renderGoals(payload);
    renderChyron(payload);
    if (nodes.progressFill) nodes.progressFill.style.transform = 'scaleX(0)';
    setText(nodes.stageLabel, 'SLIDE 01 / 06');
  }

  function handle(raw) {
    var payload;
    try { payload = JSON.parse(raw); } catch (error) { return; }
    if (payload.type === 'waiting') {
      setStatus('waiting', 'no data yet');
      renderGoals({ goals: null });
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
