'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_SPARKLINE_POINTS = 40;
const MAX_CHRONICLE = 30;
// Random events (the long Event Log stories) are the most interesting chyron
// content, so they get their own retention on top of the regular window.
const MAX_RANDOM_EVENTS = 40;
const PRIORITY_TYPES = new Set(['randomEvent']);
const SERIES = ['score', 'gnp', 'power'];

function defaultHistory() {
  return {
    sparklines: { score: [], gnp: [], power: [] },
    // Turn number of each sparkline point (parallel to sparklines[key]).
    sparklineTurns: { score: [], gnp: [], power: [] },
    warLedger: [],
  };
}

function readEvents(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (error) {
    return null;
  }
}

/**
 * Dedupe key for a headline: the same news often arrives twice in slightly
 * different forms (hook: "Nara has grown to size 4", in-game log:
 * "<color=...>Nara has grown to size 4.</color>"), so compare stripped text.
 */
function headlineKey(headline) {
  return String(headline || '')
    .replace(/<\/?color[^>]*>/gi, '')
    .replace(/\[\/?COLOR[A-Z_]*\]/g, '')
    .replace(/\[(NEWLINE|PARAGRAPH)\]/g, ' ')
    .replace(/\[ICON_[A-Z_]+\]/g, '')
    .replace(/<[^>]+>/g, '')
    .toLowerCase()
    .replace(/[\s.!]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Keep the newest MAX_CHRONICLE regular entries plus MAX_RANDOM_EVENTS priority ones. */
function trimChronicle(entries) {
  let regular = 0;
  let priority = 0;
  const keep = new Array(entries.length).fill(false);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (PRIORITY_TYPES.has(entries[i].type)) {
      if (priority < MAX_RANDOM_EVENTS) { keep[i] = true; priority += 1; }
    } else if (regular < MAX_CHRONICLE) {
      keep[i] = true;
      regular += 1;
    }
  }
  return entries.filter((_, i) => keep[i]);
}

/** Drop later duplicates (by headlineKey) from an existing chronicle. */
function dedupeChronicle(entries) {
  const seen = new Set();
  const out = [];
  for (const e of entries || []) {
    const key = headlineKey(e && e.headline);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

function isValidEvents(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Array.isArray(value.chronicleEvents) || Array.isArray(value.combatDeltas);
}

function archiveCampaign(dataDir, campaignId, history, chronicle) {
  if (!campaignId) return;
  try {
    const dir = path.join(dataDir, 'campaigns', String(campaignId));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'history.json'),
      JSON.stringify({ campaignId, history, chronicle }, null, 2) + '\n'
    );
  } catch (error) {
    // Archiving is best-effort; never block the live payload.
  }
}

/** Ensure the history object has every array, upgrading older persisted state. */
function normalizeHistory(history, lastTurn) {
  const h = history && typeof history === 'object' ? history : defaultHistory();
  if (!h.sparklines || typeof h.sparklines !== 'object') h.sparklines = {};
  if (!h.sparklineTurns || typeof h.sparklineTurns !== 'object') h.sparklineTurns = {};
  for (const key of SERIES) {
    if (!Array.isArray(h.sparklines[key])) h.sparklines[key] = [];
    const values = h.sparklines[key];
    let turns = h.sparklineTurns[key];
    if (!Array.isArray(turns) || turns.length !== values.length) {
      // Legacy state without turn numbers: assume consecutive turns ending
      // at the last seen turn.
      const end = typeof lastTurn === 'number' ? lastTurn : values.length;
      turns = values.map((_, i) => end - (values.length - 1 - i));
      h.sparklineTurns[key] = turns;
    }
  }
  if (!Array.isArray(h.warLedger)) h.warLedger = [];
  return h;
}

/** Record one point per series for `turn`, replacing any point at or after it. */
function recordSparklinePoint(history, turn, values) {
  for (const key of SERIES) {
    const v = values[key];
    if (typeof v !== 'number') continue;
    const pts = history.sparklines[key];
    const turns = history.sparklineTurns[key];
    if (turn !== null) {
      // Drop anything at or after this turn: handles save-reloads and the
      // second (EndPlayerTurn) snapshot of the same turn.
      while (turns.length && turns[turns.length - 1] >= turn) {
        turns.pop();
        pts.pop();
      }
    }
    pts.push(v);
    turns.push(turn);
    if (pts.length > MAX_SPARKLINE_POINTS) {
      history.sparklines[key] = pts.slice(-MAX_SPARKLINE_POINTS);
      history.sparklineTurns[key] = turns.slice(-MAX_SPARKLINE_POINTS);
    }
  }
}

function rebuildWarLedger(state) {
  state.history.warLedger = Object.keys(state.warLedgerEnemy || {}).map(function (key) {
    const e = state.warLedgerEnemy[key];
    const hk = e.hammerKills || 0;
    const hl = e.hammerLosses || 0;
    const eff = hl > 0 ? hk / hl : (hk > 0 ? hk : 0);
    return {
      enemyPlayerId: e.enemyPlayerId,
      kills: e.kills,
      losses: e.losses,
      hammerKills: hk,
      hammerLosses: hl,
      hammerEfficiency: Math.round(eff * 100) / 100,
    };
  });
}

function tagCurrentTurn(state, turn) {
  for (const ev of state.chronicle || []) {
    if (typeof ev.turn !== 'number') ev.turn = null;
    ev.isCurrentTurn = turn !== null && ev.turn === turn;
  }
}

/**
 * Apply one events.json batch. The exporter clears its buffers after every
 * flush, so each distinct write of events.json is a new batch and must be
 * processed exactly once (the caller dedupes by file mtime).
 */
function applyEvents(state, events) {
  if (!events || typeof events !== 'object') return { applied: false };
  const meta = events.meta || {};
  if (meta.campaignId && state.campaignId && meta.campaignId !== state.campaignId) {
    // Stale file from a previous game.
    return { applied: false, reason: 'campaign mismatch' };
  }
  const evTurn = typeof meta.turn === 'number' ? meta.turn : (typeof state.lastTurn === 'number' ? state.lastTurn : null);
  state.history = normalizeHistory(state.history, state.lastTurn);
  if (!state.warLedgerEnemy) state.warLedgerEnemy = {};

  if (Array.isArray(events.combatDeltas)) {
    for (const d of events.combatDeltas) {
      if (!d || typeof d !== 'object') continue;
      const enemy = d.enemyPlayerId;
      const hammer = Number(d.hammerCost) || 0;
      if (!state.warLedgerEnemy[enemy]) {
        state.warLedgerEnemy[enemy] = {
          enemyPlayerId: enemy, kills: 0, losses: 0, hammerKills: 0, hammerLosses: 0,
        };
      }
      const entry = state.warLedgerEnemy[enemy];
      if (d.result === 'LOST') {
        entry.losses += 1;
        entry.hammerLosses += hammer;
      } else {
        entry.kills += 1;
        entry.hammerKills += hammer;
      }
    }
    rebuildWarLedger(state);
  }

  let existing = dedupeChronicle(state.chronicle);
  const batchSeen = new Set();
  for (const ev of Array.isArray(events.chronicleEvents) ? events.chronicleEvents : []) {
    if (!ev || typeof ev !== 'object') continue;
    const key = headlineKey(ev.headline);
    if (!key || batchSeen.has(key)) continue;
    batchSeen.add(key);
    // An event may carry its own turn (random events do); else the batch's.
    const turnOf = typeof ev.turn === 'number' ? ev.turn : evTurn;
    const at = existing.findIndex((e) => headlineKey(e.headline) === key);
    if (at !== -1) {
      // Same news seen before. If it is being reported for a newer turn
      // (e.g. the hook fired while the turn ended, the game's own log line
      // arrives at the start of the next one), refresh it to that turn and
      // move it to the end so it is current news again.
      const old = existing[at];
      if (turnOf === null || (typeof old.turn === 'number' && old.turn >= turnOf)) continue;
      existing.splice(at, 1);
      const hasColor = (h) => /<color|\[COLOR/i.test(String(h || ''));
      const keepOld = hasColor(old.headline) && !hasColor(ev.headline);
      existing.push({
        type: old.type === 'randomEvent' ? old.type : (keepOld ? old.type : (ev.type || old.type)),
        headline: keepOld ? old.headline : (ev.headline || old.headline),
        isPlayerInvolved: !!(old.isPlayerInvolved || ev.isPlayerInvolved),
        isCurrentTurn: false,
        turn: turnOf,
      });
      continue;
    }
    existing.push({
      type: ev.type || 'event',
      headline: ev.headline || '',
      isPlayerInvolved: !!ev.isPlayerInvolved,
      isCurrentTurn: false,
      turn: turnOf,
    });
  }
  state.chronicle = trimChronicle(existing);
  tagCurrentTurn(state, typeof state.lastTurn === 'number' ? state.lastTurn : evTurn);
  return { applied: true };
}

function applySnapshot(state, snapshot, events, dataDir) {
  const result = { campaignChanged: false, reloaded: false };
  const meta = (snapshot && snapshot.meta) || {};
  const turn = (typeof meta.turn === 'number') ? meta.turn : null;
  const campaignId = meta.campaignId || null;
  const demo = (snapshot && snapshot.demographics) || {};
  const psp = demo.powerSeriesPoint || {};

  // Campaign change detection.
  if (campaignId && state.campaignId && campaignId !== state.campaignId) {
    archiveCampaign(dataDir, state.campaignId, state.history, state.chronicle);
    state.history = defaultHistory();
    state.chronicle = [];
    state.lastTurn = null;
    state.warLedgerEnemy = {};
    result.campaignChanged = true;
  }
  if (campaignId) state.campaignId = campaignId;

  state.history = normalizeHistory(state.history, state.lastTurn);
  const history = state.history;

  if (turn !== null && state.lastTurn !== null && turn < state.lastTurn) {
    // Save reload into the past: the war ledger can't be rewound reliably.
    state.warLedgerEnemy = {};
    result.reloaded = true;
  }

  recordSparklinePoint(history, turn, { score: psp.score, gnp: psp.gnp, power: psp.power });

  if (turn !== null) state.lastTurn = turn;

  // Optional inline events (used by tests / one-shot callers).
  if (events) applyEvents(state, events);

  // Reconcile the war ledger with current war state (reset on peace).
  if (!state.warLedgerEnemy) state.warLedgerEnemy = {};
  const rivals = (snapshot && snapshot.diplomacy && snapshot.diplomacy.rivals) || [];
  const atWarWith = new Set();
  for (const r of rivals) {
    if (r && r.isAtWar) atWarWith.add(r.playerId);
  }
  const globallyAtWar = !!(snapshot && snapshot.military && snapshot.military.isAtWar);
  if (!globallyAtWar) {
    state.warLedgerEnemy = {};
  } else {
    for (const enemy of Object.keys(state.warLedgerEnemy)) {
      if (!atWarWith.has(Number(enemy))) delete state.warLedgerEnemy[enemy];
    }
  }
  rebuildWarLedger(state);

  tagCurrentTurn(state, turn);
  return result;
}

module.exports = {
  applySnapshot,
  applyEvents,
  defaultHistory,
  normalizeHistory,
  readEvents,
  isValidEvents,
  headlineKey,
  dedupeChronicle,
  archiveCampaign,
  MAX_SPARKLINE_POINTS,
};
