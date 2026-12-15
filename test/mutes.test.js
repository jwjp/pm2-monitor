import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMuteStore, parseDuration, runMuteCommand } from '../src/mutes.js';
import { shareInFlight } from '../src/pm2.js';

test('mutes: durations', () => {
  assert.equal(parseDuration('10m'), 600000);
  assert.equal(parseDuration('2h'), 7200000);
  assert.equal(parseDuration('7d'), 604800000);
  for (const bad of ['0m', '8d', '10', 'm', '-1h', '1.5h', undefined]) assert.equal(parseDuration(bad), null);
});

test('mutes: the command line writes what the monitor reads', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm2-monitor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mutes.json');
  const logs = [];
  const logger = { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };
  let clock = 1000;
  const now = () => clock;
  const store = createMuteStore({ file, now, logger });
  const run = (...argv) => runMuteCommand(argv, { store, now, logger, formatTime: (date) => date.toISOString() });

  assert.equal((await store.load()).size, 0);
  assert.equal(await run('mute', 'api', '10m'), 0);
  assert.equal(await run('mute', 'all', '1h'), 0);
  assert.deepEqual([...await store.load()], [['api', 601000], ['*', 3601000]]);

  assert.equal(await run('unmute', 'all'), 0);
  assert.equal(await run('mutes'), 0);
  assert.match(logs.at(-1), /^api: muted until/);
  clock = 601000;
  assert.equal((await store.load()).size, 0);

  for (const bad of [['mute'], ['mute', 'api'], ['mute', 'api', 'soon'], ['mute', 'a', 'b', '10m'], ['unmute']]) {
    assert.equal(await run(...bad), 1);
  }

  // A broken file mutes nothing, warns once, and is replaced by the next command.
  await fs.writeFile(file, '{');
  logs.length = 0;
  assert.equal((await store.load()).size, 0);
  await store.load();
  assert.equal(logs.length, 1);
  assert.equal(await run('mute', 'api', '10m'), 0);
  assert.equal((await store.load()).size, 1);
});

test('pm2: overlapping reads share one run, later ones start another', async () => {
  let runs = 0;
  const read = shareInFlight(async () => { runs += 1; if (runs === 2) throw new Error('boom'); return runs; });
  assert.deepEqual(await Promise.all([read(), read(), read()]), [1, 1, 1]);
  await assert.rejects(read(), /boom/);
  assert.equal(await read(), 3);
});
