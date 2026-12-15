import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('../pm2-monitor.js', import.meta.url));

test('entry: a scheduled dry run does not write the state or history file', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm2-monitor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // Stands in for PM2: prints one errored app.
  const jlist = JSON.stringify([{ pm_id: 0, name: 'api', pm2_env: { status: 'errored' } }]);
  const windows = process.platform === 'win32';
  const pm2 = path.join(dir, windows ? 'pm2.cmd' : 'pm2');
  await fs.writeFile(pm2, windows ? `@echo ${jlist}\r\n` : `#!/bin/sh\necho '${jlist}'\n`, { mode: 0o755 });

  const child = spawn(process.execPath, [ENTRY, '--dry-run'], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      PM2_BIN: pm2,
      PORT: '0',
      CRON_SCHEDULE: '0 0 1 1 *',
      STATE_FILE: path.join(dir, 'state.json'),
      STATUS_LOG_FILE: path.join(dir, 'history.json'),
    },
  });
  t.after(() => child.kill());
  let output = '';
  const exited = new Promise((resolve) => child.on('exit', resolve));
  child.stderr.on('data', (chunk) => { output += chunk; });
  child.stdout.on('data', (chunk) => {
    output += chunk;
    // Logged once the first check is done; the 'shutdown' message then ends the run like PM2 does.
    if (output.includes('Next scheduled check') && child.connected) setImmediate(() => child.connected && child.send('shutdown'));
  });

  assert.equal(await exited, 0, output);
  assert.match(output, /Process Status Alert/);
  assert.deepEqual((await fs.readdir(dir)).sort(), [path.basename(pm2)]);
});

test('entry: an app can be muted without a webhook in the environment', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm2-monitor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, MUTE_FILE: path.join(dir, 'mutes.json'), SLACK_WEBHOOK_URL: '', DISCORD_WEBHOOK_URL: '', DRY_RUN: '' };
  const run = (...args) => spawnSync(process.execPath, [ENTRY, ...args], { env, encoding: 'utf8' });

  const muted = run('mute', 'api', '10m');
  assert.equal(muted.status, 0, muted.stderr);
  assert.match(muted.stdout, /Muted 'api' until/);
  assert.match(run('mutes').stdout, /^api: muted until/);
  assert.equal(run('mute', 'api').status, 1);
});
