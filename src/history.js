import { readSaved } from './storage.js';
import { createJsonSaver } from './json-file.js';

/**
 * Keeps status snapshots in memory (newest first) and persists them to a JSON
 * file so history survives restarts. Without a `file` the history is kept in
 * memory only.
 */
export function createHistory({ file, maxEntries, archive, saveIntervalMs = 0, now = () => Date.now(), logger = console }) {
  let entries = [];
  const saver = file ? createJsonSaver({ file, getData: () => entries, saveIntervalMs, now, logger }) : null;

  return {
    async load() {
      if (archive) {
        entries = archive.list(maxEntries);
        return;
      }
      if (!file) return;
      const parsed = await readSaved(file, Array.isArray, logger);
      if (parsed) entries = parsed.filter(entry => Array.isArray(entry?.processes)).slice(0, maxEntries);
    },

    add(snapshot) {
      try { archive?.migrate([snapshot]); } catch (error) { logger.error('[Error] SQLite history: ' + error.message); }
      entries.unshift(snapshot);
      if (entries.length > maxEntries) entries.length = maxEntries;
      saver?.markDirty();
    },

    list(limit = maxEntries) {
      return entries.slice(0, limit);
    },

    /**
     * Writes the history to disk and never throws. The whole file is rewritten
     * each time, so unless `force` is set it is saved at most every
     * `saveIntervalMs`; the shutdown path forces a final save.
     */
    async flush(options) {
      await saver?.flush(options);
    },
  };
}
