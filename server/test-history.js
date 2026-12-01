'use strict';

const { applySnapshot, applyEvents, defaultHistory, normalizeHistory } = require('./history');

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
  // h1 was reported again on turn 2, so it is current news again (refreshed, not duplicated).
  assert(current.length === 2, 'h1 (re-reported) and h2 should both be current');
  applyEvents(state4, { meta: { turn: 2 }, chronicleEvents: [{ type: 't3', headline: 'h3', turn: 1 }] });
  assert(!state4.chronicle.some(function (e) { return e.headline === 'h3' && e.isCurrentTurn; }), 'an explicit per-event turn should override the batch turn');
  console.log('  OK: chronicle dedup + isCurrentTurn tagging');

  // 5. Reload trimming late in the game (rolling 40-point window)
  const state5 = { history: defaultHistory(), chronicle: [], campaignId: 'c1', lastTurn: null, warLedgerEnemy: {} };
  for (let t = 150; t <= 200; t += 1) {
    applySnapshot(state5, snap(t, { score: t, gnp: t, power: t }, null, false), null, '/tmp');
  }
  assert(state5.history.sparklines.score.length === 40, 'expected 40-point window');
  applySnapshot(state5, snap(195, { score: 1195, gnp: 1, power: 1 }, null, false), null, '/tmp');
  const sc = state5.history.sparklines.score;
  assert(sc[sc.length - 1] === 1195 && sc[sc.length - 2] === 194, 'reload at turn 195 should drop turns 195-200, got tail ' + sc.slice(-3));
  assert(state5.history.sparklineTurns.score[sc.length - 1] === 195, 'turn tracking mismatch');
  console.log('  OK: late-game reload trims by turn (200 -> 195)');

  // 6. Two events.json flushes in one turn are both applied; highlight survives
  //    the EndPlayerTurn snapshot of the same turn.
  const state6 = { history: defaultHistory(), chronicle: [], campaignId: 'c1', lastTurn: null, warLedgerEnemy: {} };
  applySnapshot(state6, snap(10, { score: 1, gnp: 1, power: 1 }, null, true), null, '/tmp');
  applyEvents(state6, { meta: { campaignId: 'c1', turn: 10 }, chronicleEvents: [{ type: 'a', headline: 'begin' }], combatDeltas: [{ enemyPlayerId: 3, result: 'LOST', hammerCost: 20 }] });
  applySnapshot(state6, snap(10, { score: 2, gnp: 2, power: 2 }, null, true), null, '/tmp');
  applyEvents(state6, { meta: { campaignId: 'c1', turn: 10 }, chronicleEvents: [{ type: 'a', headline: 'end' }], combatDeltas: [{ enemyPlayerId: 3, result: 'KILLED', hammerCost: 30 }] });
  const led = state6.history.warLedger[0];
  assert(led && led.kills === 1 && led.losses === 1, 'both flushes should reach the war ledger');
  assert(state6.chronicle.every(function (e) { return e.isCurrentTurn; }), 'same-turn events should stay highlighted');
  assert(state6.history.sparklines.score.length === 1 && state6.history.sparklines.score[0] === 2, 'same-turn snapshot should replace, not append');
  applySnapshot(state6, snap(11, { score: 3, gnp: 3, power: 3 }, null, true), null, '/tmp');
  assert(state6.chronicle.every(function (e) { return !e.isCurrentTurn; }), 'highlight should clear next turn');
  const stale = applyEvents(state6, { meta: { campaignId: 'other', turn: 11 }, chronicleEvents: [{ type: 'x', headline: 'y' }] });
  assert(!stale.applied, 'events from another campaign must be ignored');
  console.log('  OK: per-flush event ingestion, same-turn highlight, campaign guard');

  // 7. Legacy persisted history (no sparklineTurns) is upgraded
  const legacy = normalizeHistory({ sparklines: { score: [1, 2, 3], gnp: [], power: [] }, warLedger: [] }, 50);
  assert(legacy.sparklineTurns.score.join(',') === '48,49,50', 'legacy turns should end at lastTurn');
  console.log('  OK: legacy history upgrade');

  // 8. Same news in two forms (hook + in-game log with color tags) shows once
  const state8 = { history: defaultHistory(), chronicle: [], campaignId: 'c1', lastTurn: 359, warLedgerEnemy: {} };
  applyEvents(state8, { meta: { turn: 359 }, chronicleEvents: [{ type: 'cityGrowth', headline: 'Nara has grown to size 4' }] });
  applyEvents(state8, { meta: { turn: 360 }, chronicleEvents: [{ type: 'gameMessage', headline: '<color=252,147,40,255>Nara has grown to size 4.</color>' }] });
  assert(state8.chronicle.length === 1, 'normalized duplicate should be dropped, got ' + state8.chronicle.length);
  // persisted duplicates from older versions are cleaned on the next batch
  state8.chronicle.push({ type: 'gameMessage', headline: 'NARA has grown to size 4!', turn: 360 });
  applyEvents(state8, { meta: { turn: 361 }, chronicleEvents: [] });
  assert(state8.chronicle.length === 1, 'legacy duplicate should be cleaned');
  console.log('  OK: normalized headline dedupe (tags, case, punctuation)');

  // 9. Random events survive a flood of routine messages
  const state9 = { history: defaultHistory(), chronicle: [], campaignId: 'c1', lastTurn: 1, warLedgerEnemy: {} };
  applyEvents(state9, { meta: { turn: 1 }, chronicleEvents: [{ type: 'randomEvent', headline: 'A rare monsoon floods Kyoto.' }] });
  const flood = [];
  for (let i = 0; i < 60; i += 1) flood.push({ type: 'gameMessage', headline: 'routine ' + i });
  applyEvents(state9, { meta: { turn: 2 }, chronicleEvents: flood });
  assert(state9.chronicle.some(function (e) { return e.type === 'randomEvent'; }), 'random event was pushed out');
  assert(state9.chronicle.filter(function (e) { return e.type !== 'randomEvent'; }).length === 30, 'regular window should stay 30');
  console.log('  OK: random events kept outside the 30-entry window');

  // 10. A repeat reported for a newer turn becomes current again (no drop)
  const state10 = { history: defaultHistory(), chronicle: [], campaignId: 'c1', lastTurn: 372, warLedgerEnemy: {} };
  applyEvents(state10, { meta: { turn: 372 }, chronicleEvents: [{ type: 'cityGrowth', headline: 'Kagoshima has grown to size 7' }, { type: 'x', headline: 'older news' }] });
  applySnapshot(state10, snap(373, { score: 1, gnp: 1, power: 1 }, null, false), null, '/tmp');
  applyEvents(state10, { meta: { turn: 373 }, chronicleEvents: [{ type: 'gameMessage', headline: '<color=1,2,3,255>Kagoshima has grown to size 7.</color>' }] });
  const cur10 = state10.chronicle.filter(function (e) { return e.isCurrentTurn; });
  assert(cur10.length === 1 && /color/.test(cur10[0].headline), 'newer repeat should refresh to current turn with the colored text');
  assert(state10.chronicle.length === 2 && state10.chronicle[1] === cur10[0], 'refreshed entry should move to the end without duplicating');
  // the same turn reported again is still a no-op
  applyEvents(state10, { meta: { turn: 373 }, chronicleEvents: [{ type: 'cityGrowth', headline: 'Kagoshima has grown to size 7' }] });
  assert(state10.chronicle.length === 2 && /color/.test(state10.chronicle[1].headline), 'same-turn repeat must not change anything');
  console.log('  OK: newer-turn repeats refresh to current instead of being dropped');

  console.log('History tests PASSED');
}

try { run(); } catch (error) { console.error('History tests FAILED: ' + error.message); process.exit(1); }
