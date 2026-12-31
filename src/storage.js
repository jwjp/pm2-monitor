import fs from 'node:fs/promises';
import { readFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { writeJsonFile } from './json-file.js';

export async function lockMonitor(file) {
  const token = process.pid + ':' + randomUUID();
  try {
    await fs.writeFile(file, token, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = await fs.readFile(file, 'utf8');
    const pid = Number(owner.split(':')[0]);
    let stale = false;
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); } catch (e) { stale = e.code === 'ESRCH'; }
    }
    if (!stale) throw new Error('Monitor state is locked. Check ' + file);
    // Contenders must agree on the same stale owner before retiring a lock.
    const guard = file + '.reclaim';
    await fs.writeFile(guard, token, { flag: 'wx' });
    try {
      if (await fs.readFile(file, 'utf8') !== owner) throw new Error('Monitor lock changed');
      await fs.unlink(file);
      await fs.writeFile(file, token, { flag: 'wx', mode: 0o600 });
    } finally { await fs.unlink(guard); }
  }
  return () => {
    try { if (readFileSync(file, 'utf8') === token) unlinkSync(file); } catch { /* already removed */ }
  };
}

export async function readSaved(file, valid, logger = console) {
  for (const name of [file, file + '.bak']) {
    try {
      const data = JSON.parse(await fs.readFile(name, 'utf8'));
      if (!valid(data)) {
        if (data?.version !== undefined && data.version !== 1) {
          logger.warn('[Warn] ' + file + ' has an unsupported monitor state version.');
          return null;
        }
        throw new Error('Invalid data');
      }
      if (name !== file) logger.warn('[Warn] Recovered backup for ' + file);
      return data;
    } catch (error) {
      if (error.code !== 'ENOENT') logger.warn('[Warn] Could not read ' + name + ': ' + error.message);
    }
  }
  return null;
}

export function createJournal(file, enabled) {
  let writing = Promise.resolve();
  const persist = data => {
    if (!enabled) return Promise.resolve();
    const text = JSON.stringify(data);
    const result = writing.then(async () => {
      await writeJsonFile(file, text);
      await writeJsonFile(file + '.bak', text);
    });
    writing = result.catch(() => console.error('[Error] Journal save failed.'));
    return result;
  };
  return {
    persist,
    load: async () => {
      if (!enabled) return null;
      const data = await readSaved(file, item => item?.schema === 1 && Array.isArray(item.records) && Array.isArray(item.samples));
      if (!data && await fs.stat(file).catch(() => null)) throw new Error('Unreadable incident journal');
      return data;
    },
  };
}

export async function openArchive(file, retentionDays = 90) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw new Error('SQLite consistency check failed');
  }catch(error){db.close();throw error;}
  db.exec(`PRAGMA busy_timeout=3000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS history (ts INTEGER PRIMARY KEY, snapshot TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS usage (ts INTEGER, app TEXT, cpu REAL, memory REAL, online INTEGER);
    CREATE INDEX IF NOT EXISTS usage_ts ON usage(ts);
    CREATE TABLE IF NOT EXISTS failures (id INTEGER PRIMARY KEY, channel TEXT, alert TEXT);`);
  const insert = db.prepare('INSERT OR IGNORE INTO history VALUES (?,?)');
  const usage = db.prepare('INSERT INTO usage VALUES (?,?,?,?,?)');
  function add(snapshot) {
    const time = Date.parse(snapshot.timestamp);
    if (!Number.isFinite(time) || !Array.isArray(snapshot.processes)) return;
    if (!insert.run(time, JSON.stringify(snapshot)).changes) return;
    for (const p of snapshot.processes) usage.run(time, p.name, p.cpu ?? null, p.memory ?? null, Number(p.status === 'online'));
  }
  const transaction = rows => {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) add(row);
      const cutoff = Date.now() - retentionDays * 86400000;
      for (const table of ['history','usage']) db.prepare('DELETE FROM ' + table + ' WHERE ts < ?').run(cutoff);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  return {
    migrate: transaction,
    list: limit => db.prepare('SELECT snapshot FROM history ORDER BY ts DESC LIMIT ?').all(limit).map(r => JSON.parse(r.snapshot)),
    aggregate: interval => {
      const size = interval === 'hour' ? 3600000 : 86400000;
      return db.prepare('SELECT (ts / ?) * ? AS start, app, avg(cpu) AS cpu, avg(memory) AS memory, avg(online) AS availability FROM usage GROUP BY start, app ORDER BY start DESC LIMIT 5000').all(size,size);
    },
    archive: async (channel, alert) => {
      db.prepare('INSERT INTO failures(channel,alert) VALUES (?,?)').run(channel, JSON.stringify(alert));
    },
    failures: () => db.prepare('SELECT id,channel FROM failures ORDER BY id DESC LIMIT 100').all(),
    async replay(id, notifier) {
      const row = db.prepare('SELECT * FROM failures WHERE id=?').get(id);
      if (!row) return false;
      const sent = await notifier.send({ ...JSON.parse(row.alert), only: row.channel });
      if (sent) db.prepare('DELETE FROM failures WHERE id=?').run(id);
      return sent;
    },
    close: () => db.close(),
  };
}
