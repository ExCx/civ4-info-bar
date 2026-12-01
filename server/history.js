'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_SPARKLINE_POINTS = 40;
const MAX_CHRONICLE = 30;

function defaultHistory() {
  return { sparklines: { score: [], gnp: [], power: [] }, warLedger: [] };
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

function trimSparklines(sparklines, keep) {
  for (const key of Object.keys(sparklines)) {
    if (Array.isArray(sparklines[key])) {
      sparklines[key] = sparklines[key].slice(0, keep);
    }
  }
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

  const history = state.history || defaultHistory();
  if (!history.sparklines) history.sparklines = { score: [], gnp: [], power: [] };
  if (!Array.isArray(history.sparklines.score)) history.sparklines.score = [];
  if (!Array.isArray(history.sparklines.gnp)) history.sparklines.gnp = [];
  if (!Array.isArray(history.sparklines.power)) history.sparklines.power = [];
  if (!Array.isArray(history.warLedger)) history.warLedger = [];

  if (turn !== null && state.lastTurn !== null && turn <= state.lastTurn) {
    const keep = Math.max(0, Math.min(turn, MAX_SPARKLINE_POINTS));
    trimSparklines(history.sparklines, keep);
    history.warLedger = [];
    state.warLedgerEnemy = {};
    result.reloaded = true;
  }

  const isNewTurn = (state.lastTurn === null) || (turn !== null && turn > state.lastTurn);
  const score = (typeof psp.score === 'number') ? psp.score : null;
  const gnp = (typeof psp.gnp === 'number') ? psp.gnp : null;
  const power = (typeof psp.power === 'number') ? psp.power : null;
  if (isNewTurn) {
    if (score !== null) history.sparklines.score.push(score);
    if (gnp !== null) history.sparklines.gnp.push(gnp);
    if (power !== null) history.sparklines.power.push(power);
  }
  for (const key of ['score', 'gnp', 'power']) {
    if (history.sparklines[key].length > MAX_SPARKLINE_POINTS) {
      history.sparklines[key] = history.sparklines[key].slice(-MAX_SPARKLINE_POINTS);
    }
  }

  const processEvents = (state.lastProcessedTurn === undefined || state.lastProcessedTurn === null || turn === null || turn !== state.lastProcessedTurn);
  // War ledger: process combat deltas from events.
  if (processEvents && events && Array.isArray(events.combatDeltas)) {
    for (const d of events.combatDeltas) {
      if (!d || typeof d !== 'object') continue;
      const enemy = d.enemyPlayerId;
      const isLoss = d.result === 'LOST';
      const hammer = Number(d.hammerCost) || 0;
      if (!state.warLedgerEnemy) state.warLedgerEnemy = {};
      if (!state.warLedgerEnemy[enemy]) {
        state.warLedgerEnemy[enemy] = {
          enemyPlayerId: enemy,
          kills: 0,
          losses: 0,
          hammerKills: 0,
          hammerLosses: 0,
        };
      }
      const entry = state.warLedgerEnemy[enemy];
      if (isLoss) {
        entry.losses += 1;
        entry.hammerLosses += hammer;
      } else {
        entry.kills += 1;
        entry.hammerKills += hammer;
      }
    }
  }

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
      if (!atWarWith.has(Number(enemy))) {
        delete state.warLedgerEnemy[enemy];
      }
    }
  }

  history.warLedger = Object.keys(state.warLedgerEnemy).map(function (key) {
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

  // Chronicle: dedupe, tag isCurrentTurn by turn.
  const chronicleEvents = (processEvents && events && Array.isArray(events.chronicleEvents)) ? events.chronicleEvents : [];
  const existing = state.chronicle || [];
  if (processEvents) { for (const ev of existing) ev.isCurrentTurn = false; }
  const seen = new Set(existing.map(function (e) { return (e.type || '') + '|' + (e.headline || ''); }));
  for (const ev of chronicleEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const key = (ev.type || '') + '|' + (ev.headline || '');
    if (seen.has(key)) continue;
    seen.add(key);
    existing.push({
      type: ev.type || 'event',
      headline: ev.headline || '',
      isPlayerInvolved: !!ev.isPlayerInvolved,
      isCurrentTurn: true,
      _turn: turn,
    });
  }
  // Recompute isCurrentTurn for all entries based on their stored turn.
  for (const ev of existing) {
    if (typeof ev._turn === 'undefined') ev._turn = null;
    ev.isCurrentTurn = (ev._turn === turn);
    delete ev._turn;
  }
  state.chronicle = existing.slice(-MAX_CHRONICLE);

  if (turn !== null) state.lastTurn = turn;
  if (turn !== null) state.lastProcessedTurn = turn;
  state.history = history;
  return result;
}

module.exports = { applySnapshot, defaultHistory, readEvents, archiveCampaign };
