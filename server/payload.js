'use strict';

const { readGoals } = require('./goals');

const DEFAULT_HISTORY = Object.freeze({
  sparklines: {},
  warLedger: [],
});

/** Merge disk state into the single payload the OBS overlay consumes. */
function buildPayload(state) {
  return {
    type: 'snapshot',
    sentAt: new Date().toISOString(),
    snapshot: state.snapshot || null,
    goals: state.goals || null,
    assets: state.assetUrls || {},
    assetFallbacks: state.assetFallbacks || {},
    history: state.history || DEFAULT_HISTORY,
    chronicle: state.chronicle || [],
    status: {
      lastTurn: state.snapshot && state.snapshot.meta ? state.snapshot.meta.turn : null,
      lastWriteAt: state.lastWriteAt || null,
      lastBroadcastAt: state.lastBroadcastAt || null,
      watcher: state.watcherState || 'idle',
      clients: state.clients || 0,
    },
  };
}

/** Excludes volatile fields (sentAt, client count) from change detection. */
function stablePayloadKey(state) {
  return JSON.stringify({
    snapshot: state.snapshot || null,
    goals: state.goals || null,
    assets: state.assetUrls || {},
    history: state.history || DEFAULT_HISTORY,
    chronicle: state.chronicle || [],
  });
}

module.exports = { buildPayload, stablePayloadKey, readGoals, DEFAULT_HISTORY };
