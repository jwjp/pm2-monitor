import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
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

test('entry: settings are read from .env next to the script, and the environment wins', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm2-monitor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // A copy, so that a developer's own .env is neither read nor changed.
  const repo = path.dirname(ENTRY);
  for (const name of ['pm2-monitor.js', 'package.json', 'src']) await fs.cp(path.join(repo, name), path.join(dir, name), { recursive: true });
  await fs.symlink(path.join(repo, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  await fs.writeFile(path.join(dir, '.env'), [
    '# comment',
    'WEBHOOK_URL=http://127.0.0.1:9/hook?a=1&b=2',
    'WEBHOOK_URL_OPS=http://127.0.0.1:9/ops',
    'ALERT_ROUTES=webhook.ops:apps=api|worker:levels=danger',
    'CRON_SCHEDULE=* * * * *',
    'BUSINESS_HOURS=1-5 08:00-20:00',
    'CPU_THRESHOLD=70',
    'PM2_BIN="no such pm2"',
    '',
  ].join('\r\n'));

  const env = { ...process.env, CPU_THRESHOLD: '60' };
  for (const name of ['WEBHOOK_URL', 'WEBHOOK_URL_OPS', 'ALERT_ROUTES', 'CRON_SCHEDULE', 'BUSINESS_HOURS', 'PM2_BIN']) delete env[name];
  const { stdout, stderr } = spawnSync(process.execPath, [path.join(dir, 'pm2-monitor.js'), '--dry-run', '--once'], { cwd: os.tmpdir(), env, encoding: 'utf8' });
  assert.match(stdout, /Channels: Webhook, Webhook\.ops \(apps api, worker; levels danger\) \(dry run/, stderr);
  assert.match(stdout, /PM2 binary: no such pm2$/m);
  assert.match(stdout, /CPU > 60%/);
});

test('entry: a shutdown message during the first check ends the monitor', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm2-monitor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  // Stands in for a slow PM2: answers once the test has sent the message.
  const script = path.join(dir, 'slow.js');
  await fs.writeFile(script, `const fs = require('fs'); const path = require('path');
fs.writeFileSync(path.join(__dirname, 'started'), '');
setInterval(() => { if (fs.existsSync(path.join(__dirname, 'go'))) { console.log('[]'); process.exit(0); } }, 50);
`);
  const windows = process.platform === 'win32';
  const pm2 = path.join(dir, windows ? 'pm2.cmd' : 'pm2');
  await fs.writeFile(pm2, windows ? `@"${process.execPath}" "${script}"\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });

  const child = spawn(process.execPath, [ENTRY, '--dry-run'], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, PM2_BIN: pm2, PORT: '0', CRON_SCHEDULE: '0 0 1 1 *' },
  });
  t.after(() => child.kill());
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const exited = new Promise((resolve) => child.on('exit', resolve));

  const started = path.join(dir, 'started');
  while (child.exitCode === null && !await fs.access(started).then(() => true, () => false)) await sleep(50);
  child.send('shutdown');
  while (child.exitCode === null && !output.includes('Shutting down')) await sleep(50);
  await fs.writeFile(path.join(dir, 'go'), '');

  assert.equal(await exited, 0, output);
  assert.doesNotMatch(output, /Next scheduled check/);
});
