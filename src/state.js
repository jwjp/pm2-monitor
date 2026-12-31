import { readSaved } from './storage.js';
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
      return readSaved(file, data => data?.version === STATE_VERSION, logger);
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
