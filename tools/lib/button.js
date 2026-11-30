'use strict';

/**
 * Civ IV button strings come in two shapes:
 *
 *   Art/Interface/Buttons/Religions/Jewish.dds
 *   ,Art/Interface/Buttons/Civics/Despotism.dds,Art/Interface/Buttons/Civics_Civilizations_Religions_Atlas.dds,5,1
 *
 * The second form references a 64x64 cell inside a sprite-sheet atlas
 * (1-indexed column, row). The standalone file is a fallback when the atlas
 * is absent from the install (common with stripped mods).
 */

function normalizeArtPath(value) {
  if (!value) return null;
  let text = String(value).trim().replace(/\\/g, '/');
  if (text.startsWith('./')) text = text.slice(2);
  text = text.replace(/^\/+/, '');
  return text || null;
}

function parseButtonSpec(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;

  const parts = text.split(',').map((part) => part.trim());
  if (parts.length >= 4) {
    const col = Number.parseInt(parts[parts.length - 2], 10);
    const row = Number.parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(col) && Number.isFinite(row)) {
      const atlas = normalizeArtPath(parts[parts.length - 3]);
      // ",standalone,atlas,col,row" keeps a standalone fallback;
      // ",atlas,col,row" is atlas-only.
      const standalone = parts.length >= 5 ? normalizeArtPath(parts[parts.length - 4]) : null;
      if (atlas || standalone) {
        return {
          raw: text,
          standalone,
          atlas,
          col: Math.max(1, col),
          row: Math.max(1, row),
        };
      }
    }
  }

  const single = normalizeArtPath(parts.filter(Boolean)[0]);
  return single ? { raw: text, standalone: single, atlas: null, col: 1, row: 1 } : null;
}

module.exports = { parseButtonSpec, normalizeArtPath };
