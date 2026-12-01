/* Phase 3 overlay client: persistent Left Anchor + 6 rotating slides. */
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
    chyronTrack: byId('chyron-track'),
    progressFill: byId('progress-fill'),
    stageLabel: byId('stage-label'),
    slideDots: byId('slide-dots'),
  };

  var SLIDE_IDS = ['slide-economy','slide-diplomacy','slide-demographics','slide-cities','slide-gp','slide-military'];
  var SLIDE_DURATION = 19000;

  var state = {
    socket: null,
    reconnectMs: 1000,
    payload: null,
    civicKey: '',
    slideIndex: 0,
    slideOrder: [0,1,2,3,4,5],
    slideTimer: null,
    progressTimer: null,
    progressStart: 0,
    pinnedSlide: null,
    pauseRotation: false,
    lastAdvanceNonce: null,
    connectTimer: null,
  };

  window.addEventListener('error', function () { setStatus('offline', 'script error'); });

  function setText(node, value) {
    if (!node) return;
    if (value === null || value === undefined || value === '') { node.textContent = '\u2014'; return; }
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
    if (fallbackName && payload.assetFallbacks && payload.assetFallbacks[fallbackName]) return payload.assetFallbacks[fallbackName];
    return null;
  }

  function setImage(img, url) {
    if (!img) return;
    if (!url) { img.style.visibility = 'hidden'; img.removeAttribute('src'); return; }
    img.onerror = function () { img.style.visibility = 'hidden'; img.removeAttribute('src'); };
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

  function eraBadgeLabel(key) {
    var words = String(key || '').replace(/^era_/, '').replace(/_/g, ' ').trim();
    if (!words) return '\u2014';
    return words.split(' ')[0].toUpperCase();
  }

  /* ---------------- Left Anchor ---------------- */

  function renderIdentity(snapshot, payload) {
    var identity = snapshot.identity || {};
    var meta = snapshot.meta || {};
    setText(nodes.leader, identity.leaderName || 'Unknown leader');
    setText(nodes.civ, identity.civName);
    setText(nodes.portraitInitial, (identity.leaderName || '?').charAt(0).toUpperCase());
    setText(nodes.eraName, eraBadgeLabel(identity.eraKey));
    if (nodes.eraName) nodes.eraName.title = 'Era: ' + pretty(identity.eraKey, 'era_');
    if (nodes.traits) {
      while (nodes.traits.firstChild) nodes.traits.removeChild(nodes.traits.firstChild);
      var traits = identity.traits || [];
      for (var i = 0; i < traits.length; i += 1) {
        var chip = document.createElement('span');
        chip.className = 'trait-chip';
        var label = pretty(traits[i], 'trait_');
        chip.textContent = label; chip.title = label;
        nodes.traits.appendChild(chip);
      }
      if (traits.length === 0) nodes.traits.textContent = '\u2014';
    }
    var bits = [identity.difficulty, identity.gameSpeed, String(identity.mapScript || '').replace(/_/g, ' ').trim()];
    var valid = [];
    for (var j = 0; j < bits.length; j += 1) if (bits[j]) valid.push(bits[j]);
    if (nodes.settings) { nodes.settings.textContent = valid.join('  |  '); nodes.settings.title = valid.join(' | '); }
    if (nodes.bar && identity.civColorHex) nodes.bar.style.setProperty('--civ-color', identity.civColorHex);
    setImage(nodes.portrait, assetUrl(payload, identity.leaderKey, 'leader'));
  }

  function renderCivics(snapshot, payload) {
    var civics = snapshot.civics || {};
    var categories = civics.categories || [];
    var goldenAge = (snapshot.economy && snapshot.economy.goldenAge) || {};
    if (nodes.civicsPanel) {
      nodes.civicsPanel.classList.toggle('anarchy', Boolean(civics.inAnarchy));
      nodes.civicsPanel.classList.toggle('golden-age', Boolean(goldenAge.isActive));
    }
    var signature = JSON.stringify([categories.map(function (c) { return [c.categoryKey, c.civicName, c.civicKey, payload.assets ? payload.assets[c.civicKey] || null : null]; }), Boolean(civics.inAnarchy)]);
    if (signature === state.civicKey) return;
    state.civicKey = signature;
    if (!nodes.civicsGrid) return;
    while (nodes.civicsGrid.firstChild) nodes.civicsGrid.removeChild(nodes.civicsGrid.firstChild);
    var list = categories.slice(0, 8);
    while (list.length < 8) list.push(null);
    for (var i = 0; i < list.length; i += 1) {
      var cell = document.createElement('div');
      cell.className = 'civic' + (civics.inAnarchy && list[i] ? ' anarchy' : '');
      var icon = document.createElement('img');
      icon.className = 'civic-icon'; icon.alt = ''; icon.width = 22; icon.height = 22;
      var ck = list[i] && list[i].civicKey;
      setImage(icon, assetUrl(payload, ck, 'civic'));
      cell.appendChild(icon);
      var text = document.createElement('div'); text.className = 'civic-text';
      var cl = document.createElement('span'); cl.className = 'civic-category';
      cl.textContent = list[i] && list[i].categoryName ? list[i].categoryName : pretty(list[i] && list[i].categoryKey, 'civicoption_');
      text.appendChild(cl);
      var nm = document.createElement('span'); nm.className = 'civic-name';
      nm.textContent = list[i] && list[i].civicName ? list[i].civicName : '\u2014';
      text.appendChild(nm);
      cell.appendChild(text);
      cell.title = cl.textContent + ': ' + nm.textContent;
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
      nodes.religionBlock.title = hasReligion ? (religion.stateReligionName || pretty(key, 'religion_')) + (badges.length ? ' (' + badges.map(function (b) { return b.title; }).join(', ') + ')' : '') : 'No state religion';
    }
    setImage(nodes.religionIcon, assetUrl(payload, key, 'religion'));
    if (nodes.religionName) nodes.religionName.textContent = hasReligion ? '' : 'NONE';
    if (!nodes.religionBadges) return;
    while (nodes.religionBadges.firstChild) nodes.religionBadges.removeChild(nodes.religionBadges.firstChild);
    for (var i = 0; i < badges.length; i += 1) {
      var b = document.createElement('span');
      b.className = 'religion-badge ' + badges[i].cls;
      b.textContent = badges[i].code; b.title = badges[i].title;
      nodes.religionBadges.appendChild(b);
    }
  }

  var goalTimer = null;
  function renderGoals(payload) {
    var goals = payload.goals || {};
    var list = Array.isArray(goals.strategicGoals) ? goals.strategicGoals : [];
    if (list.length === 0 && typeof goals.primaryPlan === 'string' && goals.primaryPlan.trim()) list = [goals.primaryPlan.trim()];
    if (goalTimer) { clearInterval(goalTimer); goalTimer = null; }
    var idx = 0;
    function showGoal() {
      var text = list.length ? list[idx % list.length] : 'No strategy set \u2014 open /control to add one.';
      if (nodes.goalPrimary) {
        nodes.goalPrimary.textContent = text;
        nodes.goalPrimary.classList.toggle('empty', list.length === 0);
      }
      if (nodes.goalPanel) nodes.goalPanel.title = list.length ? list.join(' | ') : 'Strategic goal is empty';
    }
    showGoal();
    if (list.length > 1) goalTimer = setInterval(function () { idx += 1; showGoal(); }, 7000);
    state.pinnedSlide = (goals.uiOverrides && goals.uiOverrides.pinnedSlide) || null;
    state.pauseRotation = Boolean(goals.uiOverrides && goals.uiOverrides.pauseRotation);
    var newNonce = (goals.uiOverrides && goals.uiOverrides.advanceNonce) || 0;
    if (state.lastAdvanceNonce !== null && newNonce !== state.lastAdvanceNonce) {
      var order = state.slideOrder || [0,1,2,3,4,5];
      var pos = order.indexOf(state.slideIndex);
      if (pos < 0) pos = 0;
      pos = (pos + 1) % order.length;
      showSlide(order[pos]);
      if (!state.pinnedSlide && !state.pauseRotation) { state.progressStart = Date.now(); animateProgress(); }
    }
    state.lastAdvanceNonce = newNonce;
    applySlidePinning();
  }

  /* ---------------- Chyron ---------------- */

  var COLOR_TAG_MAP = {
    'COLOR_RED': '#E63946', 'COLOR_BLUE': '#4DA6FF', 'COLOR_GREEN': '#6BCB77',
    'COLOR_YELLOW': '#F4C430', 'COLOR_CYAN': '#38B2AC', 'COLOR_MAGENTA': '#C06C84',
    'COLOR_ORANGE': '#E88D4F', 'COLOR_WHITE': '#F4E6C8', 'COLOR_TECH_TEXT': '#4DA6FF',
    'COLOR_HIGHLIGHT_TEXT': '#F4C430', 'COLOR_UNIT_TEXT': '#E63946', 'COLOR_GOLD': '#F4C430',
  };
  var TYPE_COLOR_MAP = {
    'techAcquired': '#4DA6FF', 'buildingBuilt': '#C8A253', 'projectBuilt': '#C8A253',
    'combatResult': '#E63946', 'unitKilled': '#E63946', 'cityBuilt': '#6BCB77',
    'cityAcquired': '#6BCB77', 'cityGrowth': '#6BCB77', 'religionFounded': '#C06C84',
    'religionSpread': '#C06C84', 'stateReligion': '#C06C84', 'goldenAge': '#F4C430',
    'goldenAgeEnd': '#9AA7BC', 'changeWar': '#E63946', 'worstEnemy': '#E88D4F',
    'gameMessage': null,
  };
  function stripColorTags(str) {
    return String(str)
      .replace(/<\/?color[^>]*>/gi, '')
      .replace(/\[\/?COLOR[A-Z_]*\]/g, '')
      .replace(/\[NEWLINE\]/g, ' ')
      .replace(/\[PARAGRAPH\]/g, ' ')
      .replace(/\[ICON_[A-Z_]+\]/g, '');
  }
  function colorFromTag(str) {
    var m = String(str).match(/<color=\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (m) return 'rgb(' + m[1] + ',' + m[2] + ',' + m[3] + ')';
    var m2 = String(str).match(/\[COLOR_[A-Z_]+\]/);
    if (m2) {
      var tag = m2[0].slice(1, -1);
      return COLOR_TAG_MAP[tag] || null;
    }
    return null;
  }
  // Bad news is reddish whatever color the game tagged it with.
  var CHYRON_BAD_NEWS = /\bdestroy(ed|s)?\b|\bwon['\u2019]?t trade\b|\bwill not trade\b/i;
  var CHYRON_BAD_COLOR = '#FF5C5C';

  function colorForType(type, rawText) {
    if (CHYRON_BAD_NEWS.test(stripColorTags(rawText))) return CHYRON_BAD_COLOR;
    var c = colorFromTag(rawText);
    if (c) return c;
    if (type && TYPE_COLOR_MAP[type]) return TYPE_COLOR_MAP[type];
    return '#F4E6C8';
  }

  var CHYRON_PX_PER_SEC = 50; // spec: 45-55 px/sec

  /*
   * The chyron is a queue, not a loop: each headline enters from the right,
   * scrolls across once and is removed after it leaves the left edge. New
   * headlines are pulled from the current playlist only when there is room,
   * so when the turn changes, previous-turn headlines already on screen
   * finish their flow and the playlist switches to the new turn's content.
   * Only `transform` is animated (one translate3d on the track per frame).
   */
  var chyron = { playlist: [], fillers: [], playlistKey: '', next: 0, fillNext: 0, units: [], offset: null, total: 0, lastTs: 0, running: false };

  /** Status lines: the playlist on a quiet turn, otherwise spacers between repeats. */
  function chyronStatus(payload) {
    var parts = [];
    var snap = payload.snapshot || {};
    var meta = snap.meta || {};
    var ident = snap.identity || {};
    var cur = (snap.tech || {}).current || {};
    if (meta.turn !== undefined && meta.turn !== null) parts.push({ text: 'Turn ' + meta.turn + (meta.yearText ? ' \u00B7 ' + meta.yearText : ''), color: '#9AA7BC' });
    if (ident.leaderName) parts.push({ text: ident.leaderName + (ident.civName ? ' \u00B7 ' + ident.civName : ''), color: '#F4E6C8' });
    if (cur.techName || cur.techKey) parts.push({ text: 'Researching ' + (cur.techName || cur.techKey) + (cur.progressPct !== undefined ? ' \u00B7 ' + cur.progressPct + '%' : ''), color: '#4DA6FF' });
    if ((snap.military || {}).isAtWar) parts.push({ text: 'AT WAR', highlight: true, color: '#E63946' });
    if (parts.length === 0) {
      parts.push({ text: 'CIV IV INFO BAR \u00B7 LEFT ANCHOR ONLINE', color: '#9AA7BC' });
      parts.push({ text: 'Strategic goals update live from /control', color: '#9AA7BC' });
    }
    return parts;
  }

  function chyronPlaylist(payload) {
    var goals = payload.goals || {};
    var manual = Array.isArray(goals.manualChyron) ? goals.manualChyron : [];
    var parts = [];
    if (manual.length > 0) {
      for (var m = 0; m < manual.length; m += 1) if (manual[m]) parts.push({ text: stripColorTags(String(manual[m])), highlight: true, color: '#F4C430' });
      return parts;
    }
    // Current turn only. Random events (Event Log stories) lead, newest
    // first; then the regular entries in the order they happened.
    var all = payload.chronicle || [];
    var stories = [];
    var regular = [];
    for (var a = 0; a < all.length; a += 1) {
      if (!all[a] || !all[a].headline || !all[a].isCurrentTurn) continue;
      if (all[a].type === 'randomEvent') stories.push(all[a]); else regular.push(all[a]);
    }
    var chronicle = stories.reverse().concat(regular);
    var seenText = {};
    for (var i = 0; i < chronicle.length; i += 1) {
      var e = chronicle[i];
      var raw = String(e.headline);
      var text = stripColorTags(raw).replace(/\s+/g, ' ').trim();
      var dedupe = text.toLowerCase().replace(/[\s.!]+$/, '');
      if (!text || seenText[dedupe]) continue;
      seenText[dedupe] = true;
      var story = e.type === 'randomEvent';
      parts.push({ text: text, highlight: false, story: story, color: story ? '#FFE3A3' : colorForType(e.type, raw) });
    }
    return parts;
  }

  function renderChyron(payload) {
    if (!nodes.chyronTrack) return;
    var main = chyronPlaylist(payload);
    var status = chyronStatus(payload);
    var fillers = status;
    if (main.length === 0) { main = status; fillers = []; } // quiet turn: status is the content
    var key = JSON.stringify([main, fillers]);
    if (key !== chyron.playlistKey) {
      // New content: queue it from its first item. Whatever is already on
      // screen keeps scrolling until it has left the strip.
      chyron.playlist = main;
      chyron.fillers = fillers;
      chyron.playlistKey = key;
      chyron.next = 0;
      chyron.fillNext = 0;
    }
    startChyron();
  }

  // A headline may come back only after this many other headlines have passed.
  var CHYRON_MIN_REPEAT_GAP = 3;

  /** Next part not among the last few headlines (no side-by-side repeats). */
  function pickChyronPart() {
    var visible = {};
    var counted = 0;
    for (var u = chyron.units.length - 1; u >= 0 && counted < CHYRON_MIN_REPEAT_GAP; u -= 1) {
      if (!chyron.units[u].text) continue;
      visible[chyron.units[u].text] = true;
      counted += 1;
    }
    var lists = [['playlist', 'next'], ['fillers', 'fillNext']];
    for (var l = 0; l < lists.length; l += 1) {
      var list = chyron[lists[l][0]];
      for (var i = 0; i < list.length; i += 1) {
        var idx = (chyron[lists[l][1]] + i) % list.length;
        if (!visible[list[idx].text]) {
          chyron[lists[l][1]] = (idx + 1) % list.length;
          return list[idx];
        }
      }
    }
    return null; // too few distinct lines: leave a gap rather than repeat
  }

  function pushChyronUnit(el, text) {
    nodes.chyronTrack.appendChild(el);
    var width = el.offsetWidth;
    chyron.units.push({ el: el, width: width, text: text });
    chyron.total += width;
  }

  function appendChyronUnit(part, viewport) {
    // After a gap the tail is already inside the strip: pad so the new
    // headline still enters from the right edge instead of popping in.
    var gap = viewport - (chyron.offset + chyron.total);
    if (gap > 1) {
      var spacer = document.createElement('span');
      spacer.className = 'chyron-unit';
      spacer.style.width = Math.ceil(gap) + 'px';
      pushChyronUnit(spacer, null);
    }
    var unit = document.createElement('span');
    unit.className = 'chyron-unit';
    var span = document.createElement('span');
    span.className = 'chyron-item' + (part.highlight ? ' highlight' : '') + (part.story ? ' story' : '');
    span.style.color = part.color || '#F4E6C8';
    span.textContent = part.text;
    unit.appendChild(span);
    // Separator is its own element with symmetric margins so it sits
    // dead-center between two headlines.
    var sep = document.createElement('span');
    sep.className = 'chyron-sep';
    sep.textContent = '\u25C6';
    unit.appendChild(sep);
    pushChyronUnit(unit, part.text);
  }

  function chyronFrame(ts) {
    var strip = nodes.chyronTrack.parentNode;
    var viewport = (strip && strip.clientWidth) || 1720;
    if (chyron.offset === null) chyron.offset = viewport; // enter from the right
    var dt = chyron.lastTs ? Math.min(0.1, (ts - chyron.lastTs) / 1000) : 0;
    chyron.lastTs = ts;
    chyron.offset -= CHYRON_PX_PER_SEC * dt;
    // Drop units that have fully left the left edge (they completed their flow).
    while (chyron.units.length && chyron.offset + chyron.units[0].width <= 0) {
      var gone = chyron.units.shift();
      chyron.offset += gone.width;
      chyron.total -= gone.width;
      if (gone.el.parentNode) gone.el.parentNode.removeChild(gone.el);
    }
    if (!chyron.units.length) { chyron.offset = Math.max(chyron.offset, 0); }
    // Pull the next headline once the tail is about to enter the strip.
    var guard = 0;
    while (chyron.offset + chyron.total < viewport + 40 && guard < 50) {
      var part = pickChyronPart();
      if (!part) break;
      appendChyronUnit(part, viewport);
      guard += 1;
    }
    nodes.chyronTrack.style.transform = 'translate3d(' + chyron.offset.toFixed(2) + 'px,0,0)';
    window.requestAnimationFrame(chyronFrame);
  }

  function startChyron() {
    if (chyron.running) return;
    chyron.running = true;
    while (nodes.chyronTrack.firstChild) nodes.chyronTrack.removeChild(nodes.chyronTrack.firstChild);
    window.requestAnimationFrame(chyronFrame);
  }

  /* ---------------- Economy slide ---------------- */

  function renderEconomy(snapshot, payload) {
    var economy = snapshot.economy || {};
    var sliders = economy.sliders || {};
    function setSlider(id, pctId, value) {
      var v = Math.max(0, Math.min(100, Number(value) || 0));
      var fill = byId(id); var pct = byId(pctId);
      if (fill) fill.style.transform = 'scaleX(' + (v / 100) + ')';
      if (pct) pct.textContent = v + '%';
    }
    setSlider('sl-sci', 'sl-sci-pct', sliders.science);
    setSlider('sl-gold', 'sl-gold-pct', sliders.gold);
    setSlider('sl-cul', 'sl-cul-pct', sliders.culture);
    setSlider('sl-esp', 'sl-esp-pct', sliders.espionage);
    var t = economy.treasury || {};
    setText(byId('tr-gold'), t.currentGold);
    setText(byId('tr-gpt'), t.netGpt);
    // Runway: turns until bankruptcy while losing gold (null = not shrinking).
    var runwayNode = byId('tr-runway');
    if (typeof t.runwayTurns === 'number') {
      setText(runwayNode, t.runwayTurns + (t.runwayTurns === 1 ? ' turn' : ' turns'));
      if (runwayNode) runwayNode.style.color = t.runwayTurns < 10 ? 'var(--alert)' : 'var(--treasury)';
    } else {
      setText(runwayNode, typeof t.netGpt === 'number' ? '\u221E' : '\u2014');
      if (runwayNode) runwayNode.style.color = '';
    }
    var y = economy.yields || {};
    setText(byId('yd-beakers'), y.beakers);
    setText(byId('yd-culture'), y.culture);
    setText(byId('yd-esp'), y.espionage);

    var tech = snapshot.tech || {};
    var cur = tech.current || {};
    setText(byId('tech-current-name'), cur.techName || cur.techKey || '\u2014');
    var pct = Math.max(0, Math.min(100, Number(cur.progressPct) || 0));
    var tf = byId('tech-progress'); if (tf) tf.style.transform = 'scaleX(' + (pct / 100) + ')';
    setText(byId('tech-pct'), pct + '%');
    setText(byId('tech-turns'), (cur.turnsLeft === null || cur.turnsLeft === undefined ? '\u2014' : cur.turnsLeft) + ' turns');

    var recent = byId('tech-recent');
    if (recent) {
      while (recent.firstChild) recent.removeChild(recent.firstChild);
      var rc = tech.recentCompleted || [];
      for (var i = 0; i < rc.length && i < 3; i += 1) {
        var li = document.createElement('li');
        var name = (typeof rc[i] === 'string') ? rc[i] : (rc[i] && (rc[i].techName || rc[i].techKey));
        li.textContent = pretty(name, 'tech_');
        recent.appendChild(li);
      }
      if (rc.length === 0) { var li2 = document.createElement('li'); li2.textContent = '\u2014'; li2.style.color = '#9AA7BC'; recent.appendChild(li2); }
    }
    function renderChips(id, keys) {
      var node = byId(id); if (!node) return;
      while (node.firstChild) node.removeChild(node.firstChild);
      var list = keys || [];
      if (list.length === 0) { var s = document.createElement('span'); s.className = 'chip'; s.textContent = '\u2014'; s.style.color = '#9AA7BC'; node.appendChild(s); return; }
      for (var i = 0; i < list.length; i += 1) {
        var chip = document.createElement('span');
        chip.className = 'chip';
        var k = (typeof list[i] === 'string') ? list[i] : (list[i] && (list[i].techKey || list[i]));
        chip.textContent = pretty(k, 'tech_');
        node.appendChild(chip);
      }
    }
    renderChips('tech-monopoly', tech.monopolyTechs);
    renderChips('tech-tradeable', tech.tradeableFromAi);
  }

  /* ---------------- Diplomacy slide ---------------- */

  function renderDiplomacy(snapshot, payload) {
    var diplomacy = snapshot.diplomacy || {};
    var rivals = diplomacy.rivals || [];
    var grid = byId('rival-grid');
    if (!grid) return;
    while (grid.firstChild) grid.removeChild(grid.firstChild);
    var page = byId('rival-page');
    var shown = rivals.slice(0, 6);
    if (page) page.textContent = rivals.length > 6 ? 'Page 1 of ' + Math.ceil(rivals.length / 6) + ' \u00B7 ' + rivals.length + ' rivals met' : (rivals.length + ' rivals met');
    for (var i = 0; i < shown.length; i += 1) {
      var r = shown[i];
      var card = document.createElement('div');
      var cls = 'rival-card';
      if (r.isAtWar) cls += ' war';
      else if (r.isPlottingWar) cls += ' plotting';
      else if (r.isNeighbor) cls += ' neighbor';
      card.className = cls;
      var img = document.createElement('img'); img.className = 'rival-portrait'; img.alt = '';
      setImage(img, assetUrl(payload, r.leaderKey, 'leader'));
      card.appendChild(img);
      var body = document.createElement('div'); body.className = 'rival-body';
      var headRow = document.createElement('div'); headRow.className = 'rival-head-row';
      var nm = document.createElement('div'); nm.className = 'rival-name'; nm.textContent = r.leaderName || '\u2014';
      var cv = document.createElement('div'); cv.className = 'rival-civ'; cv.textContent = pretty(r.civKey, 'civ_');
      headRow.appendChild(nm); headRow.appendChild(cv);
      body.appendChild(headRow);
      var badges = document.createElement('div'); badges.className = 'rival-badges';
      if (r.isAtWar) { var b = document.createElement('span'); b.className = 'rival-badge'; b.textContent = 'AT WAR'; b.style.color = 'var(--alert)'; badges.appendChild(b); }
      if (r.isPlottingWar) { var b2 = document.createElement('span'); b2.className = 'rival-badge'; b2.textContent = 'PLOTTING'; b2.style.color = 'var(--alert)'; badges.appendChild(b2); }
      if (r.isNeighbor) { var b3 = document.createElement('span'); b3.className = 'rival-badge'; b3.textContent = 'NEIGHBOR'; badges.appendChild(b3); }
      if (r.vassalOfPlayerId !== null && r.vassalOfPlayerId !== undefined) { var b4 = document.createElement('span'); b4.className = 'rival-badge'; b4.textContent = 'VASSAL'; badges.appendChild(b4); }
      if (r.worstEnemyLeaderKey) { var b5 = document.createElement('span'); b5.className = 'rival-badge'; b5.textContent = 'WE: ' + pretty(r.worstEnemyLeaderKey, 'leader_'); badges.appendChild(b5); }
      body.appendChild(badges);
      var meta = document.createElement('div'); meta.className = 'rival-meta';
      var score = document.createElement('span'); score.textContent = 'Score ' + (r.score === null || r.score === undefined ? '\u2014' : r.score);
      // Rank by score among you + the civs you've met (the in-game scoreboard set).
      var rankedOf = (snapshot.diplomacy && snapshot.diplomacy.rankedCount) || 0;
      var rank = document.createElement('span'); rank.textContent = r.scoreRank ? ' (#' + r.scoreRank + (rankedOf ? ' of ' + rankedOf : '') + ')' : '';
      var att = document.createElement('span'); att.className = 'rival-attitude ' + (r.attitude || ''); att.textContent = r.attitude || '\u2014';
      score.appendChild(rank); meta.appendChild(score); meta.appendChild(att);
      body.appendChild(meta);
      card.appendChild(body);
      grid.appendChild(card);
    }
    if (shown.length === 0) {
      var empty = document.createElement('div'); empty.style.color = '#9AA7BC'; empty.style.padding = '20px'; empty.textContent = 'No rivals met yet.'; grid.appendChild(empty);
    }
  }

  /* ---------------- Demographics slide ---------------- */

  function renderDemographics(snapshot, payload) {
    var demo = snapshot.demographics || {};
    var rows = byId('demo-rows');
    if (rows) {
      while (rows.firstChild) rows.removeChild(rows.firstChild);
      var metrics = demo.metrics || [];
      for (var i = 0; i < metrics.length; i += 1) {
        var m = metrics[i];
        var tr = document.createElement('tr');
        var cells = [m.name || '\u2014', m.rank, m.myValue, m.rivalBest, m.rivalAvg];
        for (var c = 0; c < cells.length; c += 1) {
          var td = document.createElement('td');
          var v = cells[c];
          td.textContent = (v === null || v === undefined) ? '\u2014' : v;
          tr.appendChild(td);
        }
        rows.appendChild(tr);
      }
      if (metrics.length === 0) {
        var tr2 = document.createElement('tr'); var td2 = document.createElement('td'); td2.colSpan = 5; td2.textContent = '\u2014'; td2.style.color = '#9AA7BC'; tr2.appendChild(td2); rows.appendChild(tr2);
      }
    }
    renderSparkline(byId('spark-score'), historyArray(payload, ['score']), '#C8A253');
    renderSparkline(byId('spark-gnp'), historyArray(payload, ['gnp']), '#4DA6FF');
    renderSparkline(byId('spark-power'), historyArray(payload, ['power']), '#E88D4F');
  }

  function historyArray(payload, keys) {
    var history = payload.history || {};
    var sp = history.sparklines || {};
    for (var k = 0; k < keys.length; k += 1) {
      if (Array.isArray(sp[keys[k]])) return sp[keys[k]];
    }
    // try nested
    for (var name in sp) {
      if (!Object.prototype.hasOwnProperty.call(sp, name)) continue;
      if (keys.indexOf(name.toLowerCase()) !== -1 && Array.isArray(sp[name])) return sp[name];
    }
    return [];
  }

  function renderSparkline(svg, values, color) {
    if (!svg) return;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var w = 200, h = 40, pad = 2;
    if (!Array.isArray(values) || values.length < 2) {
      var t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      t.setAttribute('x', '100'); t.setAttribute('y', '22'); t.setAttribute('text-anchor', 'middle');
      t.setAttribute('fill', '#9AA7BC'); t.setAttribute('font-size', '11');
      t.textContent = 'no data';
      svg.appendChild(t);
      return;
    }
    var min = Math.min.apply(null, values);
    var max = Math.max.apply(null, values);
    if (max === min) { max = min + 1; }
    var pts = [];
    for (var i = 0; i < values.length; i += 1) {
      var x = pad + (i / (values.length - 1)) * (w - 2 * pad);
      var y = h - pad - ((values[i] - min) / (max - min)) * (h - 2 * pad);
      pts.push(x.toFixed(1) + ',' + y.toFixed(1));
    }
    var poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    poly.setAttribute('points', pts.join(' '));
    poly.setAttribute('fill', 'none');
    poly.setAttribute('stroke', color);
    poly.setAttribute('stroke-width', '1.6');
    poly.setAttribute('stroke-linejoin', 'round');
    poly.setAttribute('stroke-linecap', 'round');
    svg.appendChild(poly);
    // last point dot
    var last = pts[pts.length - 1].split(',');
    var dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    dot.setAttribute('cx', last[0]); dot.setAttribute('cy', last[1]); dot.setAttribute('r', '2.2');
    dot.setAttribute('fill', color);
    svg.appendChild(dot);
  }

  /* ---------------- Cities slide ---------------- */

  function renderCities(snapshot, payload) {
    var cities = snapshot.cities || {};
    var featured = cities.featured || [];
    var grid = byId('city-grid'); var empty = byId('city-empty');
    if (grid) {
      while (grid.firstChild) grid.removeChild(grid.firstChild);
      if (featured.length === 0) {
        if (empty) empty.textContent = cities.isPreSettlement ? 'Pre-settlement \u2014 no cities yet.' : 'No featured cities.';
        grid.style.display = 'none';
        if (empty) empty.style.display = 'block';
      } else {
        grid.style.display = 'grid';
        if (empty) empty.style.display = 'none';
        for (var i = 0; i < featured.length; i += 1) {
          var c = featured[i];
          var card = document.createElement('div'); card.className = 'city-card';
          var name = document.createElement('div'); name.className = 'city-name'; name.textContent = c.name || '\u2014';
          card.appendChild(name);
          var role = document.createElement('div'); role.className = 'city-role'; role.textContent = c.roleTag || 'city';
          card.appendChild(role);
          var pop = document.createElement('div'); pop.className = 'city-pop'; pop.textContent = 'Pop ' + (c.population === null || c.population === undefined ? '\u2014' : c.population);
          card.appendChild(pop);
          var build = document.createElement('div'); build.className = 'city-build';
          var bt = (c.buildTurnsLeft && c.buildTurnsLeft < 1000) ? c.buildTurnsLeft : null;
          build.textContent = (c.buildName || pretty(c.buildKey, 'building_')) + (bt ? ' \u00B7 ' + bt + ' turns' : '');
          card.appendChild(build);
          var bar = document.createElement('div'); bar.className = 'city-bar';
          var fill = document.createElement('div'); fill.className = 'city-bar-fill'; fill.style.transform = 'scaleX(' + (Math.max(0, Math.min(100, Number(c.buildProgressPct) || 0)) / 100) + ')'; fill.style.transformOrigin = 'left center';
          bar.appendChild(fill); card.appendChild(bar);
          var stats = document.createElement('div'); stats.className = 'city-stats';
          stats.innerHTML = '<span>\uD83C\uDF3E ' + (c.foodNet || 0) + '</span><span>\u2692 ' + (c.hammersNet || 0) + '</span><span>\uD83D\uDCB0 ' + (c.commerceNet || 0) + '</span>';
          card.appendChild(stats);
          var delta = document.createElement('div'); delta.className = 'city-delta ' + ((c.happyDelta || 0) >= 0 ? 'pos' : 'neg');
          delta.textContent = 'Happy ' + (c.happyDelta >= 0 ? '+' : '') + (c.happyDelta || 0) + ' \u00B7 Health ' + (c.healthDelta >= 0 ? '+' : '') + (c.healthDelta || 0) + (c.whipAngerTurns ? ' \u00B7 whip ' + c.whipAngerTurns + 't' : '');
          card.appendChild(delta);
          grid.appendChild(card);
        }
      }
    }
  }

  /* ---------------- GP & Wonders slide ---------------- */

  function renderGP(snapshot, payload) {
    var gpw = snapshot.greatPeopleAndWonders || {};
    var cands = gpw.gpCandidates || [];
    var container = byId('gp-candidates');
    if (container) {
      while (container.firstChild) container.removeChild(container.firstChild);
      var shown = cands.slice(0, 2);
      for (var i = 0; i < shown.length; i += 1) {
        var g = shown[i];
        var card = document.createElement('div'); card.className = 'gp-card';
        var head = document.createElement('div');
        var city = document.createElement('span'); city.className = 'gp-city'; city.textContent = g.cityName || '\u2014';
        head.appendChild(city);
        var turns = document.createElement('span'); turns.className = 'gp-turns'; turns.textContent = (g.turnsLeft === null || g.turnsLeft === undefined ? '\u2014' : g.turnsLeft) + ' turns';
        head.appendChild(turns);
        card.appendChild(head);
        var odds = document.createElement('div'); odds.className = 'gp-odds';
        var total = 0;
        var oddsList = g.odds || [];
        for (var o = 0; o < oddsList.length; o += 1) total += Number(oddsList[o].pct) || 0;
        for (var o = 0; o < oddsList.length; o += 1) {
          var odd = document.createElement('span'); odd.className = 'gp-odd';
          odd.textContent = pretty(oddsList[o].unitKey || oddsList[o].unitName, 'unit_') + ' ' + (oddsList[o].pct || 0) + '%';
          odds.appendChild(odd);
        }
        card.appendChild(odds);
        var bar = document.createElement('div'); bar.className = 'gp-bar';
        var fill = document.createElement('div'); fill.className = 'gp-bar-fill';
        fill.style.transform = 'scaleX(' + (Math.min(100, total || 0) / 100) + ')'; fill.style.transformOrigin = 'left center';
        bar.appendChild(fill); card.appendChild(bar);
        container.appendChild(card);
      }
      if (shown.length === 0) {
        var empty = document.createElement('div'); empty.style.color = '#9AA7BC'; empty.style.padding = '8px'; empty.textContent = 'No GP candidates.'; container.appendChild(empty);
      }
    }
    var wip = byId('wip-list');
    if (wip) {
      while (wip.firstChild) wip.removeChild(wip.firstChild);
      var list = gpw.wondersInProgress || [];
      for (var i = 0; i < list.length; i += 1) {
        var w = list[i];
        var card = document.createElement('div'); card.className = 'wip-card';
        var name = document.createElement('div'); name.className = 'wip-name'; name.textContent = w.wonderName || pretty(w.wonderKey, 'building_');
        card.appendChild(name);
        var meta = document.createElement('div'); meta.className = 'wip-meta';
        meta.textContent = (w.cityName || '') + (w.turnsLeft ? ' \u00B7 ' + w.turnsLeft + ' turns' : '');
        card.appendChild(meta);
        wip.appendChild(card);
      }
      if (list.length === 0) {
        var e = document.createElement('div'); e.style.color = '#9AA7BC'; e.style.fontSize = '13px'; e.textContent = 'None in progress.'; wip.appendChild(e);
      }
    }
    var owned = byId('owned-wonders');
    if (owned) {
      while (owned.firstChild) owned.removeChild(owned.firstChild);
      var ow = gpw.ownedWonders || [];
      for (var i = 0; i < ow.length; i += 1) {
        var chip = document.createElement('span'); chip.className = 'wonder-chip';
        chip.textContent = pretty(ow[i], 'building_');
        owned.appendChild(chip);
      }
      if (ow.length === 0) {
        var e2 = document.createElement('span'); e2.className = 'wonder-chip'; e2.style.color = '#9AA7BC'; e2.style.borderColor = 'var(--divider)'; e2.textContent = '\u2014'; owned.appendChild(e2);
      }
    }
  }

  /* ---------------- Military slide ---------------- */

  function renderMilitary(snapshot, payload) {
    var mil = snapshot.military || {};
    var units = byId('mil-units');
    if (units) {
      while (units.firstChild) units.removeChild(units.firstChild);
      var top = mil.topUnits || [];
      for (var i = 0; i < top.length; i += 1) {
        var row = document.createElement('div'); row.className = 'mil-unit-row';
        var nm = document.createElement('span'); nm.className = 'mil-unit-name'; nm.textContent = pretty(top[i].unitKey, 'unit_');
        var ct = document.createElement('span'); ct.className = 'mil-unit-count'; ct.textContent = top[i].count;
        row.appendChild(nm); row.appendChild(ct);
        units.appendChild(row);
      }
      if (top.length === 0) {
        var e = document.createElement('div'); e.style.color = '#9AA7BC'; e.style.fontSize = '13px'; e.textContent = '\u2014'; units.appendChild(e);
      }
    }
    setText(byId('mil-upkeep'), mil.unitUpkeepGold);
    var ratios = byId('mil-ratios');
    if (ratios) {
      while (ratios.firstChild) ratios.removeChild(ratios.firstChild);
      var pr = mil.powerRatios || [];
      for (var i = 0; i < pr.length; i += 1) {
        var row = document.createElement('div'); row.className = 'mil-ratio-row';
        var nm = document.createElement('span'); nm.className = 'mil-ratio-name'; nm.textContent = pretty(pr[i].leaderKey, 'leader_');
        var v = document.createElement('span');
        if (pr[i].hasIntel === false || pr[i].ratio === null || pr[i].ratio === undefined) {
          v.className = 'mil-ratio-val none'; v.textContent = 'No Intel';
        } else {
          var ratio = Number(pr[i].ratio);
          v.className = 'mil-ratio-val ' + (ratio >= 1 ? 'good' : 'bad');
          v.textContent = ratio.toFixed(2) + 'x';
        }
        row.appendChild(nm); row.appendChild(v);
        ratios.appendChild(row);
      }
      if (pr.length === 0) {
        var e2 = document.createElement('div'); e2.style.color = '#9AA7BC'; e2.style.fontSize = '13px'; e2.textContent = '\u2014'; ratios.appendChild(e2);
      }
    }
    var ggFill = byId('gg-fill');
    var cur = Number(mil.greatGeneralXpCurrent) || 0;
    var tgt = Number(mil.greatGeneralXpTarget) || 0;
    if (ggFill) ggFill.style.transform = 'scaleX(' + (tgt > 0 ? Math.min(1, cur / tgt) : 0) + ')';
    setText(byId('gg-text'), cur + ' / ' + (tgt || '\u2014') + ' XP');
    setText(byId('ww-level'), mil.warWearinessLevel);
    var ledger = byId('war-ledger');
    if (ledger) {
      if (mil.isAtWar) {
        ledger.textContent = 'At war \u2014 power ratios above' + (mil.warWearinessLevel ? ' \u00B7 WW ' + mil.warWearinessLevel : '');
      } else {
        ledger.textContent = 'No active war';
      }
    }
  }

  /* ---------------- Slide engine ---------------- */

  function buildSlideOrder(payload) {
    var order = [0,1,2,3,4,5];
    var snapshot = payload && payload.snapshot;
    var mil = snapshot && snapshot.military;
    if (mil && mil.isAtWar) {
      // double weight for military slide (index 5)
      order = [0,1,2,3,4,5,5];
    }
    return order;
  }

  function showSlide(idx) {
    for (var i = 0; i < SLIDE_IDS.length; i += 1) {
      var el = byId(SLIDE_IDS[i]);
      if (!el) continue;
      el.classList.toggle('active', i === idx);
    }
    if (nodes.slideDots) {
      var dots = nodes.slideDots.querySelectorAll('.dot');
      for (var d = 0; d < dots.length; d += 1) dots[d].classList.toggle('active', d === idx);
    }
    if (nodes.stageLabel) nodes.stageLabel.textContent = 'SLIDE ' + String(idx + 1).padStart(2, '0') + ' / 06';
    state.slideIndex = idx;
  }

  function applySlidePinning() {
    if (state.pinnedSlide) {
      showSlide(state.pinnedSlide - 1);
      stopRotation();
      if (nodes.progressFill) { nodes.progressFill.style.transition = 'none'; nodes.progressFill.style.transform = 'scaleX(1)'; }
      return;
    }
    if (state.pauseRotation) {
      stopRotation();
      if (nodes.progressFill) nodes.progressFill.style.transform = 'scaleX(1)';
      return;
    }
    startRotation();
  }

  function startRotation() {
    stopRotation();
    state.slideOrder = state.payload ? buildSlideOrder(state.payload) : [0,1,2,3,4,5];
    // find current position in order
    var pos = state.slideOrder.indexOf(state.slideIndex);
    if (pos < 0) pos = 0;
    state.progressStart = Date.now();
    animateProgress();
    state.slideTimer = setInterval(function () {
      pos = (pos + 1) % state.slideOrder.length;
      showSlide(state.slideOrder[pos]);
      state.progressStart = Date.now();
      animateProgress();
    }, SLIDE_DURATION);
  }

  function stopRotation() {
    if (state.slideTimer) { clearInterval(state.slideTimer); state.slideTimer = null; }
    if (state.progressTimer) { clearInterval(state.progressTimer); state.progressTimer = null; }
  }

  function animateProgress() {
    if (state.progressTimer) clearInterval(state.progressTimer);
    if (!nodes.progressFill) return;
    nodes.progressFill.style.transition = 'none';
    nodes.progressFill.style.transform = 'scaleX(0)';
    void (nodes.progressFill && nodes.progressFill.offsetWidth);
    nodes.progressFill.style.transition = 'transform ' + SLIDE_DURATION + 'ms linear';
    nodes.progressFill.style.transform = 'scaleX(1)';
  }

  /* ---------------- Render all ---------------- */

  function render(payload) {
    state.payload = payload;
    if (payload.snapshot) {
      renderIdentity(payload.snapshot, payload);
      renderCivics(payload.snapshot, payload);
      renderReligion(payload.snapshot, payload);
      renderEconomy(payload.snapshot, payload);
      renderDiplomacy(payload.snapshot, payload);
      renderDemographics(payload.snapshot, payload);
      renderCities(payload.snapshot, payload);
      renderGP(payload.snapshot, payload);
      renderMilitary(payload.snapshot, payload);
    }
    renderGoals(payload);
    renderChyron(payload);
    var mil = payload.snapshot && payload.snapshot.military;
    if (nodes.progressFill) nodes.progressFill.classList.toggle('war', !!(mil && mil.isAtWar));
    // update slide order if war state changed
    var newOrder = buildSlideOrder(payload);
    if (JSON.stringify(newOrder) !== JSON.stringify(state.slideOrder)) {
      state.slideOrder = newOrder;
      if (!state.pinnedSlide && !state.pauseRotation) startRotation();
    }
    if (!state.pinnedSlide && !state.pauseRotation && !state.slideTimer) startRotation();
  }

  function handle(raw) {
    var payload;
    try { payload = JSON.parse(raw); } catch (error) { return; }
    if (payload.type === 'waiting') { setStatus('waiting', 'no data yet'); renderGoals({ goals: null }); return; }
    if (payload.type !== 'snapshot') return;
    render(payload);
    setStatus('online', 'live');
  }

  function scheduleReconnect() { setTimeout(connect, state.reconnectMs); state.reconnectMs = Math.min(10000, state.reconnectMs * 2); }

  function connect() {
    var scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    var socket;
    try { socket = new WebSocket(scheme + '//' + window.location.host + '/ws'); } catch (error) { scheduleReconnect(); return; }
    state.socket = socket;
    state.connectTimer = setTimeout(function () { if (socket.readyState === WebSocket.CONNECTING) socket.close(); }, 8000);
    socket.onopen = function () { clearTimeout(state.connectTimer); state.reconnectMs = 1000; setStatus('online', 'live'); };
    socket.onmessage = function (event) { handle(event.data); };
    socket.onclose = function () { clearTimeout(state.connectTimer); setStatus('offline', 'reconnecting'); scheduleReconnect(); };
    socket.onerror = function () { };
  }

  setStatus('offline', 'connecting');
  connect();
  // initial slide
  showSlide(0);
})();
