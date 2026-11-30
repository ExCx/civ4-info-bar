'use strict';

/**
 * Six generated fallback icons (leader, unit, tech, building, civic, religion).
 * They are drawn as inline SVG and rasterized by sharp, so the pipeline never
 * depends on system fonts or ImageMagick.
 */

const GOLD = '#C8A253';
const BG = '#1A2230';
const MUTED = '#7E8CA6';

function frame(glyph) {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">',
    `<rect x="1.5" y="1.5" width="61" height="61" rx="8" fill="${BG}" stroke="${MUTED}" stroke-width="1.5"/>`,
    `<g fill="none" stroke="${GOLD}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">`,
    glyph,
    '</g>',
    '</svg>',
  ].join('');
}

const GLYPHS = {
  leader: [
    '<circle cx="32" cy="23" r="9"/>',
    '<path d="M15 51c0-10 8-16 17-16s17 6 17 16"/>',
  ].join(''),
  unit: [
    '<path d="M32 10l17 6v14c0 12-7 20-17 25-10-5-17-13-17-25V16z"/>',
    '<path d="M22 27l20 0M32 19v18"/>',
  ].join(''),
  tech: [
    '<path d="M24 12h16M27 12v12L17 46a4 4 0 0 0 4 6h22a4 4 0 0 0 4-6L37 24V12"/>',
    '<path d="M21 42h22"/>',
    '<circle cx="28" cy="48" r="1.6" fill="#C8A253" stroke="none"/>',
    '<circle cx="36" cy="50" r="1.2" fill="#C8A253" stroke="none"/>',
  ].join(''),
  building: [
    '<path d="M10 24L32 11l22 13z"/>',
    '<path d="M15 29v20M25 29v20M39 29v20M49 29v20"/>',
    '<path d="M10 53h44"/>',
  ].join(''),
  civic: [
    '<path d="M32 10v42M18 53h28"/>',
    '<path d="M14 22h36M14 22l-7 12a8 8 0 0 0 14 0zM50 22l-7 12a8 8 0 0 0 14 0z"/>',
  ].join(''),
  religion: [
    '<path d="M32 8l6 14 14 6-14 6-6 14-6-14-14-6 14-6z"/>',
    '<circle cx="32" cy="28" r="3" fill="#C8A253" stroke="none"/>',
  ].join(''),
};

/**
 * @param {import('sharp')} sharp
 * @param {string} dir output directory
 * @returns {Promise<Record<string,string>>} fallback name -> file name
 */
async function writeFallbacks(sharp, dir, fs, path) {
  fs.mkdirSync(dir, { recursive: true });
  const written = {};
  for (const [name, glyph] of Object.entries(GLYPHS)) {
    const size = name === 'leader' ? 128 : 64;
    const file = `${name}.webp`;
    const svg = Buffer.from(frame(glyph));
    await sharp(svg, { density: 144 })
      .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .webp({ quality: 92, alphaQuality: 100, effort: 5 })
      .toFile(path.join(dir, file));
    written[name] = file;
  }
  return written;
}

module.exports = { writeFallbacks, GLYPHS };
