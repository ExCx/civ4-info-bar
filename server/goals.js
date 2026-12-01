'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_PLAN_CHARS = 600;
const MAX_CHYRON_ITEMS = 12;
const MAX_CHYRON_CHARS = 280;
const SLIDE_COUNT = 6;

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS, '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

function readGoals(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (error) {
    return null;
  }
}

/**
 * Validate and normalize a goals.json document from the control panel.
 * @returns {{goals: object}|{error: string}}
 */
function normalizeGoals(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'Request body must be a JSON object' };
  }

  const ui = input.uiOverrides && typeof input.uiOverrides === 'object' && !Array.isArray(input.uiOverrides)
    ? input.uiOverrides
    : {};

  let pinnedSlide = null;
  if (ui.pinnedSlide !== null && ui.pinnedSlide !== undefined && ui.pinnedSlide !== '') {
    pinnedSlide = Number(ui.pinnedSlide);
    if (!Number.isInteger(pinnedSlide) || pinnedSlide < 1 || pinnedSlide > SLIDE_COUNT) {
      return { error: `uiOverrides.pinnedSlide must be null or an integer 1-${SLIDE_COUNT}` };
    }
  }

  let advanceNonce = Number(ui.advanceNonce);
  if (!Number.isFinite(advanceNonce) || advanceNonce < 0) advanceNonce = 0;
  advanceNonce = Math.floor(advanceNonce);

  const manualChyron = [];
  if (input.manualChyron !== undefined && input.manualChyron !== null) {
    if (!Array.isArray(input.manualChyron)) {
      return { error: 'manualChyron must be an array of strings' };
    }
    for (const item of input.manualChyron) {
      const text = cleanText(item, MAX_CHYRON_CHARS);
      if (text) manualChyron.push(text);
      if (manualChyron.length >= MAX_CHYRON_ITEMS) break;
    }
  }

  const strategicGoals = [];
  if (input.strategicGoals !== undefined && input.strategicGoals !== null) {
    if (!Array.isArray(input.strategicGoals)) {
      return { error: 'strategicGoals must be an array of strings' };
    }
    for (const item of input.strategicGoals) {
      const text = cleanText(item, MAX_PLAN_CHARS);
      if (text) strategicGoals.push(text);
      if (strategicGoals.length >= 8) break;
    }
  } else if (typeof input.primaryPlan === 'string' && input.primaryPlan.trim()) {
    const text = cleanText(input.primaryPlan, MAX_PLAN_CHARS);
    if (text) strategicGoals.push(text);
  }

  return {
    goals: {
      primaryPlan: strategicGoals.length ? strategicGoals[0] : '',
      shortTermCheck: '',
      strategicGoals,
      uiOverrides: {
        pinnedSlide,
        pauseRotation: Boolean(ui.pauseRotation),
        advanceNonce,
      },
      manualChyron,
    },
  };
}

/** Atomic write: the watcher may read goals.json while the panel saves. */
function writeGoals(file, goals) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(goals, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

module.exports = {
  readGoals,
  normalizeGoals,
  writeGoals,
  MAX_PLAN_CHARS,
  MAX_CHYRON_ITEMS,
  MAX_CHYRON_CHARS,
  SLIDE_COUNT,
};
