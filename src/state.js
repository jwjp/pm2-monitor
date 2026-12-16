import fs from 'node:fs/promises';
import { createJsonSaver } from './json-file.js';

export const STATE_VERSION = 1;

/**
 * Persists the monitor's alert and incident state so a process restart
 * continues open problems instead of treating the next check as the first.
 */
export function createMonitorState({ file, saveIntervalMs = 0, now = () => Date.now(), logger = console }) {
  let latest = null;
  const saver = createJsonSaver({ file, getData: () => latest, saveIntervalMs, now, logger });

  return {
    async load() {
      let parsed;
      try {
        parsed = JSON.parse(await fs.readFile(file, 'utf-8'));
      } catch (error) {
        if (error.code !== 'ENOENT') {
          logger.warn(`[Warn] Could not read ${file}: ${error.message}. Starting from a baseline.`);
        }
        return null;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== STATE_VERSION) {
        logger.warn(`[Warn] ${file} has an unsupported monitor state version. Starting from a baseline.`);
        return null;
      }
      return parsed;
    },

    /**
     * Remembers `snapshot` and writes it, at most every `saveIntervalMs` unless
     * `force` is set. A failed write is retried on the next call. Never throws.
     */
    save(snapshot, options) {
      latest = snapshot;
      saver.markDirty();
      return saver.flush(options);
    },
  };
}
