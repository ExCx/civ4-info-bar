'use strict';

const fs = require('node:fs');
const EventEmitter = require('node:events');

/**
 * Poll-based watcher for files written by Windows into a /mnt/c or /mnt/d path.
 * Linux inotify is unreliable there, so we stat on an interval, debounce the
 * detected change, and retry reads until a complete JSON document is present.
 */
class PollingWatcher extends EventEmitter {
  constructor(options) {
    super();
    this.file = options.file;
    this.intervalMs = options.intervalMs;
    this.debounceMs = options.debounceMs;
    this.validate = options.validate || isValidSnapshot;
    this.invalidMessage = options.invalidMessage || 'incomplete snapshot (missing meta/identity)';
    this.pending = null;
    this.lastKey = '';
    this.snapshot = null;
    this.status = 'idle';
    this.lastError = null;
    this.lastAttemptAt = null;
    this.lastWriteAt = null;
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.status = 'polling';
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref?.();
    this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.status = 'stopped';
  }

  state() {
    return {
      status: this.status,
      file: this.file,
      intervalMs: this.intervalMs,
      debounceMs: this.debounceMs,
      lastError: this.lastError,
      lastAttemptAt: this.lastAttemptAt,
      lastWriteAt: this.lastWriteAt,
      lastTurn: this.snapshot && this.snapshot.meta ? this.snapshot.meta.turn : null,
    };
  }

  tick() {
    let stats;
    try {
      stats = fs.statSync(this.file);
    } catch (error) {
      // File not created yet (or transiently locked) - keep polling silently.
      if (error.code !== 'ENOENT' && error.code !== 'EBUSY') {
        this.lastError = error.message;
      }
      return;
    }
    if (!stats.isFile() || stats.size < 2) {
      this.status = 'waiting-for-write';
      return;
    }

    const key = `${stats.mtimeMs}:${stats.size}`;
    if (this.lastKey === key) return;
    const now = Date.now();

    if (!this.pending || this.pending.key !== key) {
      this.pending = { key, dueAt: now + this.debounceMs };
      this.status = 'debouncing';
      return;
    }
    if (now < this.pending.dueAt) return;

    this.lastAttemptAt = new Date().toISOString();
    let parsed;
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      parsed = JSON.parse(text);
    } catch (error) {
      // Windows writes are not transactional: a reader can catch a partial
      // file. Retry on the next tick instead of broadcasting bad state.
      this.lastError = error.message;
      this.status = 'read-retry';
      this.pending.dueAt = now + this.intervalMs;
      return;
    }
    if (!this.validate(parsed)) {
      this.lastError = this.invalidMessage;
      this.status = 'read-retry';
      this.pending.dueAt = now + this.intervalMs;
      return;
    }

    this.lastError = null;
    this.lastKey = key;
    this.lastWriteAt = new Date(stats.mtimeMs).toISOString();
    this.pending = null;
    this.snapshot = parsed;
    this.status = 'watching';
    this.emit('snapshot', parsed, { file: this.file, mtimeMs: stats.mtimeMs, size: stats.size });
  }
}

function isValidSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!value.meta || typeof value.meta !== 'object') return false;
  if (!value.identity || typeof value.identity !== 'object') return false;
  return typeof value.meta.turn === 'number';
}

module.exports = { PollingWatcher, isValidSnapshot };
