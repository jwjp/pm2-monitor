import fs from 'node:fs/promises';

/**
 * Replaces a file through a temporary file and rename, so a reader or a crash
 * never sees half of it. Throws when the file cannot be written.
 */
export async function writeJsonFile(file, text) {
  const tmpFile = `${file}.${process.pid}.tmp`;
  try {
    await fs.writeFile(tmpFile, text, { mode: 0o600 });
    await fs.rename(tmpFile, file);
  } catch (error) {
    await fs.rm(tmpFile, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Saves changing data to a JSON file, used by src/history.js and src/state.js.
 * `getData` is read when a write is due. Writes are serialized and never throw.
 */
export function createJsonSaver({ file, getData, saveIntervalMs = 0, now = () => Date.now(), logger = console }) {
  let writing = Promise.resolve();
  let savedAt = null;
  let dirty = false;

  return {
    markDirty() {
      dirty = true;
    },

    /** Writes changed data, at most every `saveIntervalMs` unless `force` is set. */
    flush({ force = false } = {}) {
      if (!dirty) return writing;
      if (!force && savedAt !== null && now() - savedAt < saveIntervalMs) return writing;
      savedAt = now();
      dirty = false;
      // Captured now: a later change marks `dirty` again and goes into the next write.
      const text = JSON.stringify(getData());
      writing = writing.then(async () => {
        try {
          await writeJsonFile(file, text);
          await writeJsonFile(file + '.bak', text);
        } catch (error) {
          logger.error(`[Error] Failed to write ${file}: ${error.message}`);
          dirty = true;
          // savedAt was set before the write. Clear it so the next flush retries
          // inside the interval instead of waiting out a save that never landed.
          savedAt = null;
        }
      });
      return writing;
    },
  };
}
