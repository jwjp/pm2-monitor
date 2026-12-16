import fs from 'node:fs/promises';
import { createJsonSaver } from './json-file.js';

/**
 * Keeps status snapshots in memory (newest first) and persists them to a JSON
 * file so history survives restarts. Without a `file` the history is kept in
 * memory only.
 */
export function createHistory({ file, maxEntries, saveIntervalMs = 0, now = () => Date.now(), logger = console }) {
  let entries = [];
  const saver = file ? createJsonSaver({ file, getData: () => entries, saveIntervalMs, now, logger }) : null;

  return {
    async load() {
      if (!file) return;
      try {
        const parsed = JSON.parse(await fs.readFile(file, 'utf-8'));
        if (Array.isArray(parsed)) {
          // The checks and the dashboard read `processes`; one damaged entry must not fail them.
          entries = parsed.filter((entry) => Array.isArray(entry?.processes)).slice(0, maxEntries);
        } else {
          logger.warn(`[Warn] ${file} does not contain a JSON array. Starting a new history.`);
        }
      } catch (error) {
        if (error.code !== 'ENOENT') {
          logger.warn(`[Warn] Could not read ${file}: ${error.message}. Starting a new history.`);
        }
      }
    },

    add(snapshot) {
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
