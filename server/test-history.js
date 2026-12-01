'use strict';

const { applySnapshot, defaultHistory } = require('./history');

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function snap(turn, psp, deltas, isAtWar) {
  return {
    meta: { turn, campaignId: 'c1' },
    demographics: { powerSeriesPoint: psp },
    diplomacy: { rivals: [{ playerId: 3, isAtWar: !!isAtWar }] },
    military: { isAtWar: !!isAtWar },
    _events: deltas ? { combatDeltas: deltas } : null,
  };
}

function run() {
  const state = { history: defaultHistory(), chronicle: [], campaignId: null, lastTurn: null, warLedgerEnemy: {}, lastProcessedTurn: null };

  // 1. Multi-turn accumulation
  for (let t = 1; t <= 3; t += 1) {
    const s = snap(t, { score: 100 + t, gnp: 50 + t, power: 10 + t }, null, false);
    applySnapshot(state, s, null, '/tmp');
  }
  assert(state.history.sparklines.score.length === 3, 'expected 3 score points, got ' + state.history.sparklines.score.length);
  assert(state.history.sparklines.score[2] === 103, 'last score should be 103');
  console.log('  OK: multi-turn history accumulation (3 points)');

  // 2. War-ledger hammer math
  const state2 = { history: defaultHistory(), chronicle: [], campaignId: 'c1', lastTurn: 3, warLedgerEnemy: {}, lastProcessedTurn: 3 };
  const deltas = [
    { enemyPlayerId: 3, result: 'KILLED', unitKey: 'unit_warrior', hammerCost: 15 },
    { enemyPlayerId: 3, result: 'KILLED', unitKey: 'unit_warrior', hammerCost: 15 },
    { enemyPlayerId: 3, result: 'LOST', unitKey: 'unit_axeman', hammerCost: 35 },
  ];
  const s2 = snap(4, { score: 200, gnp: 90, power: 20 }, null, true);
  applySnapshot(state2, s2, { combatDeltas: deltas }, '/tmp');
  assert(state2.history.warLedger.length === 1, 'expected 1 ledger entry');
  const e = state2.history.warLedger[0];
  assert(e.kills === 2 && e.losses === 1, 'kills/losses mismatch');
  assert(e.hammerKills === 30 && e.hammerLosses === 35, 'hammer totals mismatch');
  assert(Math.abs(e.hammerEfficiency - Math.round((30 / 35) * 100) / 100) < 0.001, 'hammer efficiency mismatch: ' + e.hammerEfficiency);
  console.log('  OK: war-ledger hammer math (2 kills, 1 loss, eff=' + e.hammerEfficiency + ')');

  // 3. Save-reload trimming without duplicates
  const state3 = { history: defaultHistory(), chronicle: [], campaignId: 'c1', lastTurn: null, warLedgerEnemy: {}, lastProcessedTurn: null };
  for (let t = 1; t <= 5; t += 1) {
    applySnapshot(state3, snap(t, { score: 10 * t, gnp: 5 * t, power: t }, null, false), null, '/tmp');
  }
  assert(state3.history.sparklines.score.length === 5, 'expected 5 points before reload');
  // reload to turn 3
  applySnapshot(state3, snap(3, { score: 30, gnp: 15, power: 3 }, null, false), null, '/tmp');
  assert(state3.history.sparklines.score.length === 3, 'expected 3 points after reload trim, got ' + state3.history.sparklines.score.length);
  // no duplicate: re-apply same turn should not add
  applySnapshot(state3, snap(3, { score: 30, gnp: 15, power: 3 }, null, false), null, '/tmp');
  assert(state3.history.sparklines.score.length === 3, 'duplicate point added on reload: ' + state3.history.sparklines.score.length);
  console.log('  OK: save-reload trimming without duplicates (5 -> 3)');

  // 4. Chronicle dedup + isCurrentTurn
  const state4 = { history: defaultHistory(), chronicle: [], campaignId: 'c1', lastTurn: null, warLedgerEnemy: {}, lastProcessedTurn: null };
  applySnapshot(state4, snap(1, { score: 1, gnp: 1, power: 1 }, null, false), { chronicleEvents: [{ type: 't', headline: 'h1', isPlayerInvolved: true }] }, '/tmp');
  applySnapshot(state4, snap(2, { score: 2, gnp: 2, power: 2 }, null, false), { chronicleEvents: [{ type: 't', headline: 'h1', isPlayerInvolved: true }, { type: 't2', headline: 'h2', isPlayerInvolved: true }] }, '/tmp');
  assert(state4.chronicle.length === 2, 'expected 2 deduped events, got ' + state4.chronicle.length);
  const current = state4.chronicle.filter(function (e) { return e.isCurrentTurn; });
  assert(current.length === 1 && current[0].headline === 'h2', 'only h2 should be current turn');
  console.log('  OK: chronicle dedup + isCurrentTurn tagging');

  console.log('History tests PASSED');
}

try { run(); } catch (error) { console.error('History tests FAILED: ' + error.message); process.exit(1); }
