'use strict';

/**
 * Cache memori ringan untuk menyimpan jumlah item yang diharapkan dari wadah
 * `albumMessage` (key.id -> expectedCount) sampai foto-foto anaknya tiba.
 *
 * Bersifat best-effort: meskipun adapter restart di tengah album, pengelompokan
 * tetap akurat karena setiap foto anak membawa `parentMessageKey.id` sendiri.
 */
const DEFAULT_TTL_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 500;

function createAlbumStore({ ttlMs = DEFAULT_TTL_MS, maxEntries = MAX_ENTRIES, now = () => Date.now() } = {}) {
  const entries = new Map();

  function prune(ts) {
    for (const [key, val] of entries.entries()) {
      if (val.expiresAt <= ts) entries.delete(key);
    }
    while (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  }

  function rememberAlbum(albumId, expectedCount) {
    if (typeof albumId !== 'string' || !albumId.trim()) return;
    const count = Number(expectedCount);
    if (!Number.isInteger(count) || count < 1 || count > 200) return;

    const ts = now();
    entries.delete(albumId);
    prune(ts);
    entries.set(albumId, { expectedCount: count, expiresAt: ts + ttlMs });
  }

  function getExpectedCount(albumId) {
    if (typeof albumId !== 'string' || !albumId.trim()) return null;
    const entry = entries.get(albumId);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      entries.delete(albumId);
      return null;
    }
    return entry.expectedCount;
  }

  function clear() {
    entries.clear();
  }

  return { rememberAlbum, getExpectedCount, clear };
}

const instance = createAlbumStore();

module.exports = {
  createAlbumStore,
  instance,
};
