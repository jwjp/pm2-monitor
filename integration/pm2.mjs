/**
 * Runs the monitor under a real PM2 and checks the alerts a webhook receives.
 *
 *   PM2_BIN=/path/to/pm2 npm run test:pm2
 *
 * PM2 gets its own PM2_HOME, and the monitor runs from a copy without `.env`, so
 * no real webhook is used. On Windows, PM2 uses one named pipe whatever PM2_HOME
 * is, so the test refuses to run while another PM2 daemon answers there.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const WINDOWS = process.platform === 'win32';
const PM2_BIN = process.env.PM2_BIN;
const WAIT_MS = 60 * 1000;

const received = []; // Alerts in the order the webhook got them.
let dir;
let env;
let server;
let statusUrl;
let started = false;

function run(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, windowsHide: true, timeout: WAIT_MS, ...options }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${args.join(' ')}: ${error.message}\n${stdout}\n${stderr}`));
      else resolve(stdout);
    });
  });
}

function pm2(...args) {
  if (!WINDOWS) return run(PM2_BIN, args);
  const command = [PM2_BIN, ...args].map((arg) => `"${arg}"`).join(' ');
  return run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`], { windowsVerbatimArguments: true });
}

const monitorCommand = (...args) => run(process.execPath, [path.join(dir, 'monitor', 'pm2-monitor.js'), ...args]);
const getJson = async (route) => (await fetch(`${statusUrl}${route}`)).json();

async function waitFor(what, check) {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const result = await Promise.resolve().then(check).catch(() => null);
    if (result) return result;
    if (Date.now() > deadline) {
      const logs = await pm2('logs', 'pm2-monitor', '--nostream', '--lines', '60').catch((error) => error.message);
      throw new Error(`Timed out waiting for ${what}.\nReceived: ${JSON.stringify(received, null, 1)}\n${logs}`);
    }
    await sleep(250);
  }
}

/** Waits for an alert that arrived after `from`, an index into `received`. */
const waitForAlert = (from, app, title) => waitFor(
  `"${title}" for ${app}`,
  () => received.slice(from).find((alert) => alert.app === app && alert.title === title),
);

/** Waits until \`count\` checks that started after this call have finished. */
async function waitForChecks(count = 2) {
  let last = new Date().toISOString();
  for (let i = 0; i < count; i += 1) {
    last = await waitFor('the next check', async () => {
      const { lastCycleAt } = await getJson('/healthz');
      return lastCycleAt > last ? lastCycleAt : null;
    });
  }
}

const titlesFor = (from, app) => received.slice(from).filter((alert) => alert.app === app).map((alert) => alert.title);

before(async () => {
  assert.ok(PM2_BIN, 'Set PM2_BIN to the PM2 executable to test with.');
  if (WINDOWS) {
    const busy = await new Promise((resolve) => {
      const socket = net.connect('\\\\.\\pipe\\rpc.sock', () => { socket.destroy(); resolve(true); });
      socket.on('error', () => resolve(false));
    });
    assert.equal(busy, false, 'A PM2 daemon is already running, and Windows cannot run a second one next to it.');
  }

  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm2-monitor-it-'));
  const copy = path.join(dir, 'monitor');
  for (const name of ['pm2-monitor.js', 'ecosystem.config.cjs', 'package.json', 'src', 'node_modules']) {
    await fs.cp(path.join(REPO, name), path.join(copy, name), { recursive: true });
  }
  await fs.writeFile(path.join(dir, 'ok.js'), 'setInterval(() => {}, 1000);\n');
  await fs.writeFile(path.join(dir, 'crash.js'), "console.error('Error: database is gone'); process.exit(1);\n");

  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { received.push(JSON.parse(body)); res.end(); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // Free now; the monitor binds it a moment later.
  const port = await new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
  statusUrl = `http://127.0.0.1:${port}`;

  env = {
    ...process.env,
    PM2_HOME: path.join(dir, 'home'),
    WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/`,
    PORT: String(port),
    CRON_SCHEDULE: '*/2 * * * * *',
    RECHECK_INTERVAL_MS: '1000',
    RESTART_LOG_LINES: '5',
    INCIDENT_STABLE_MS: '0',
  };
  started = true;
  await pm2('start', path.join(dir, 'ok.js'), '--name', 'web');
  await pm2('start', path.join(dir, 'ok.js'), '--name', 'cluster', '-i', '2');
  await pm2('start', path.join(copy, 'ecosystem.config.cjs'));
  await waitFor('the first check', async () => (await getJson('/healthz')).lastCheckOk);
}, { timeout: 3 * WAIT_MS });

after(async () => {
  if (started) await pm2('kill').catch((error) => console.error(error.message));
  server?.close();
  if (dir) await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}, { timeout: WAIT_MS });

test('healthy apps are read with their usage and raise no alert', async () => {
  await waitForChecks();
  const { processes } = await getJson('/status/latest');
  assert.deepEqual(processes.map((p) => `${p.name}: ${p.status}`).sort(), ['cluster: online', 'cluster: online', 'web: online']);
  for (const p of processes) {
    assert.ok(p.memory > 0, `memory of ${p.name} is ${p.memory}`);
    assert.ok(p.pid > 0 && p.uptimeStartedAt > 0 && p.errLogPath);
  }
  assert.deepEqual(received, []);
});

test('pm2 restart is detected and confirmed, for a cluster as one app', async () => {
  for (const app of ['web', 'cluster']) {
    const from = received.length;
    await pm2('restart', app);
    await waitForAlert(from, app, 'Process Restart Detected');
    await waitForAlert(from, app, 'Restart Successful');
    await waitForChecks();
    assert.deepEqual(titlesFor(from, app), ['Process Restart Detected', 'Restart Successful']);
  }
});

test('a stopped app is reported, and again when it is back', async () => {
  const from = received.length;
  await pm2('stop', 'web');
  const alert = await waitForAlert(from, 'web', 'Process Status Alert');
  assert.match(alert.message, /`stopped`/);
  await pm2('start', 'web');
  await waitFor('the recovery', () => received.slice(from).find((item) => item.app === 'web' && item.level === 'good'));
  await waitForChecks();
  assert.equal(received.slice(from).filter((item) => item.app === 'web' && item.level === 'good').length, 1);
});

test('an app that keeps crashing is reported with its error log', async () => {
  const from = received.length;
  await pm2('start', path.join(dir, 'crash.js'), '--name', 'crash', '--max-restarts', '30', '--restart-delay', '400');
  const alert = await waitForAlert(from, 'crash', 'Restart Failed');
  assert.match(alert.message, /Error: database is gone/);
});

test('a muted app can be restarted silently', async () => {
  const from = received.length;
  await monitorCommand('mute', 'web', '10m');
  await pm2('restart', 'web');
  await waitForChecks(3);
  await monitorCommand('unmute', 'web');
  await waitForChecks();
  assert.deepEqual(titlesFor(from, 'web'), []);
});

test('restarting the monitor keeps its state, and it reports restarts it missed', async () => {
  const from = received.length;
  await pm2('stop', 'pm2-monitor');
  const log = await fs.readFile(path.join(env.PM2_HOME, 'logs', 'pm2-monitor-out.log'), 'utf8');
  assert.match(log, /Shutting down/);
  await pm2('restart', 'web');
  await pm2('start', 'pm2-monitor');
  await waitForAlert(from, 'web', 'Process Restart Detected');
  await waitForAlert(from, 'web', 'Restart Successful');
  assert.deepEqual(titlesFor(from, 'cluster'), []);
});

test('a deleted app is reported as removed', async () => {
  const from = received.length;
  await pm2('delete', 'crash');
  await waitForAlert(from, 'crash', 'App Removed');
});
