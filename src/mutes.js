import fs from 'node:fs/promises';

/** Key that mutes every app, and the monitor's own "Monitoring Failed". */
export const ALL_APPS = '*';
const MAX_MUTE_MS = 7 * 24 * 60 * 60 * 1000;
const UNIT_MS = { m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };

/** Parses "10m", "2h" or "1d" to milliseconds; null when invalid or longer than 7 days. */
export function parseDuration(text) {
  const match = /^(\d+)([mhd])$/.exec(String(text ?? ''));
  const ms = match ? Number(match[1]) * UNIT_MS[match[2]] : 0;
  return ms > 0 && ms <= MAX_MUTE_MS ? ms : null;
}

/**
 * Muted apps in a JSON file (app name -> end time). The command line writes it
 * and the running monitor reads it at every check, so no connection between the
 * two processes is needed.
 */
export function createMuteStore({ file, now = () => Date.now(), logger = console }) {
  let warned = false;

  async function read() {
    let parsed;
    try {
      parsed = JSON.parse(await fs.readFile(file, 'utf-8'));
    } catch (error) {
      if (error.code === 'ENOENT') return new Map();
      throw error;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
    return new Map(Object.entries(parsed).filter(([, until]) => Number.isFinite(until) && until > now()));
  }

  async function write(mutes) {
    const tmpFile = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmpFile, `${JSON.stringify(Object.fromEntries(mutes))}\n`);
    await fs.rename(tmpFile, file);
  }

  return {
    /** Active mutes. An unreadable file mutes nothing: a lost mute is better than a lost alert. */
    async load() {
      try {
        const mutes = await read();
        warned = false;
        return mutes;
      } catch (error) {
        if (!warned) logger.warn(`[Warn] Could not read ${file}: ${error.message}. No app is muted.`);
        warned = true;
        return new Map();
      }
    },
    async mute(app, until) {
      // An unreadable file is replaced; the monitor ignores it anyway.
      const mutes = await read().catch(() => new Map());
      mutes.set(app, until);
      await write(mutes);
    },
    /** Returns whether the app was muted. */
    async unmute(app) {
      const mutes = await read().catch(() => new Map());
      const found = mutes.delete(app);
      await write(mutes);
      return found;
    },
  };
}

export const MUTE_COMMANDS = ['mute', 'unmute', 'mutes'];

const USAGE = `Usage:
  node pm2-monitor.js mute <app|all> <duration>   duration: 10m, 2h, 1d (at most 7d)
  node pm2-monitor.js unmute <app|all>
  node pm2-monitor.js mutes`;

/** Runs a mute command and returns the exit code. */
export async function runMuteCommand([command, target, duration, ...rest], { store, formatTime, now = () => Date.now(), logger = console }) {
  const app = target === 'all' ? ALL_APPS : target;
  const label = app === ALL_APPS ? 'all apps' : `'${app}'`;

  if (command === 'mutes' && target === undefined) {
    const mutes = await store.load();
    if (mutes.size === 0) logger.log('No app is muted.');
    for (const [name, until] of mutes) logger.log(`${name === ALL_APPS ? 'all apps' : name}: muted until ${formatTime(new Date(until))}`);
    return 0;
  }
  if (command === 'unmute' && target && duration === undefined) {
    logger.log(await store.unmute(app) ? `Unmuted ${label}.` : `${label} was not muted.`);
    return 0;
  }
  const ms = command === 'mute' && target && rest.length === 0 ? parseDuration(duration) : null;
  if (ms === null) {
    logger.error(USAGE);
    return 1;
  }
  const until = now() + ms;
  await store.mute(app, until);
  logger.log(`Muted ${label} until ${formatTime(new Date(until))}. Problems that are still there then are reported.`);
  return 0;
}
