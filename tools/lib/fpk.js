'use strict';

/**
 * Minimal read-only reader for Civ IV .FPK archives.
 *
 * Confirmed on-disk layout (little endian):
 *
 *   uint32 version          (4)
 *   char   magic[4]         "FPK_"
 *   uint8  archiveVersion   (1)
 *   uint32 entryCount
 *   entryCount x {
 *     uint32 nameLength
 *     char   name[nameLength]  each byte is (original - 1)
 *     byte   padding[0..3]     so nameLength + padding is 4-byte aligned
 *     uint32 checksum
 *     uint32 tag
 *     uint32 length
 *     uint32 offset
 *   }
 *
 * Names are stored lowercase with backslashes. This module normalizes them to
 * forward slashes so lookups match XML art paths.
 */

const fs = require('node:fs');

const HEADER_SIZE = 13;
const MAX_NAME_LENGTH = 4096;

function normalizeName(name) {
  return String(name).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

function readExactly(fd, length, position) {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const bytes = fs.readSync(fd, buffer, read, length - read, position + read);
    if (bytes <= 0) throw new Error('Unexpected end of file at offset ' + (position + read));
    read += bytes;
  }
  return buffer;
}

class FpkArchive {
  constructor(file) {
    this.file = file;
    this.fd = null;
    this.version = null;
    this.archiveVersion = null;
    this.entries = new Map();
  }

  static open(file) {
    const archive = new FpkArchive(file);
    archive.loadIndex();
    return archive;
  }

  loadIndex() {
    this.fd = fs.openSync(this.file, 'r');
    try {
      const head = readExactly(this.fd, HEADER_SIZE, 0);
      this.version = head.readUInt32LE(0);
      const magic = head.toString('ascii', 4, 8);
      this.archiveVersion = head.readUInt8(8);
      const count = head.readUInt32LE(9);
      if (magic !== 'FPK_') throw new Error('Not an FPK archive: ' + this.file);
      if (this.version !== 4) throw new Error('Unsupported FPK version ' + this.version + ': ' + this.file);
      if (count > 2_000_000) throw new Error('Implausible FPK entry count ' + count + ': ' + this.file);

      let position = HEADER_SIZE;
      for (let index = 0; index < count; index += 1) {
        const nameLength = readExactly(this.fd, 4, position).readUInt32LE(0);
        position += 4;
        if (nameLength === 0 || nameLength > MAX_NAME_LENGTH) {
          throw new Error('Corrupt FPK entry name length at index ' + index + ': ' + this.file);
        }
        const padded = Math.ceil(nameLength / 4) * 4;
        const raw = readExactly(this.fd, padded, position);
        position += padded;
        const chars = Buffer.allocUnsafe(nameLength);
        for (let i = 0; i < nameLength; i += 1) chars[i] = (raw[i] - 1) & 0xff;
        const name = normalizeName(chars.toString('latin1').replace(/\0+$/g, ''));
        const meta = readExactly(this.fd, 16, position);
        position += 16;
        this.entries.set(name, {
          name,
          checksum: meta.readUInt32LE(0),
          tag: meta.readUInt32LE(4),
          length: meta.readUInt32LE(8),
          offset: meta.readUInt32LE(12),
        });
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  has(name) {
    return this.entries.has(normalizeName(name));
  }

  entry(name) {
    return this.entries.get(normalizeName(name)) || null;
  }

  read(name) {
    const entry = this.entry(name);
    if (!entry) return null;
    return readExactly(this.fd, entry.length, entry.offset);
  }

  close() {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch (error) {
        /* already closed */
      }
      this.fd = null;
    }
  }
}

/** Find .FPK files directly inside an Assets directory. */
function findArchives(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    return [];
  }
  return names
    .filter((name) => name.toLowerCase().endsWith('.fpk'))
    .map((name) => require('node:path').join(dir, name))
    .filter((file) => {
      try {
        return fs.statSync(file).isFile();
      } catch (error) {
        return false;
      }
    });
}

/**
 * Layered lookup across the four game tiers (highest priority first).
 * Loose files beat FPK contents within the same tier, matching Civ IV.
 */
class AssetResolver {
  constructor(tiers) {
    this.tiers = tiers;
    this.archives = new Map();
    this.tierArchives = new Map();
    this.stats = { loose: 0, fpk: 0, missing: 0 };
  }

  openArchives(log = () => {}) {
    for (const tier of this.tiers) {
      const files = findArchives(tier.dir);
      this.tierArchives.set(tier.id, files);
      for (const file of files) {
        try {
          const archive = FpkArchive.open(file);
          this.archives.set(file, archive);
          log(`indexed ${archive.entries.size} entries from ${file}`);
        } catch (error) {
          log(`skipped unreadable archive ${file}: ${error.message}`);
        }
      }
    }
  }

  close() {
    for (const archive of this.archives.values()) archive.close();
    this.archives.clear();
    this.tierArchives.clear();
  }

  /**
   * @returns {{kind:'loose',file:string}|{kind:'fpk',file:string,entry:object}|null}
   */
  resolve(relativePath) {
    const original = String(relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const rel = normalizeName(original);
    if (!rel) return null;

    for (const tier of this.tiers) {
      // Keep the XML's original casing for loose files (case-sensitive mounts),
      // and the normalized lowercase form for FPK names.
      for (const candidate of original === rel ? [rel] : [original, rel]) {
        const loose = require('node:path').join(tier.dir, candidate);
        try {
          if (fs.statSync(loose).isFile()) return { kind: 'loose', file: loose, tier: tier.id };
        } catch (error) {
          /* keep looking */
        }
      }
      const files = this.tierArchives.get(tier.id) || [];
      for (const file of files) {
        const archive = this.archives.get(file);
        if (!archive) continue;
        const entry = archive.entry(rel);
        if (entry) return { kind: 'fpk', file, entry, archive, tier: tier.id };
      }
    }
    return null;
  }

  read(source) {
    if (!source) return null;
    if (source.kind === 'loose') return fs.readFileSync(source.file);
    return source.archive.read(source.entry.name);
  }
}

module.exports = { FpkArchive, AssetResolver, findArchives, normalizeName, HEADER_SIZE };
