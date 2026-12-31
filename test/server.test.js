import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createStatusServer } from '../src/server.js';
import { silentLogger } from './helpers.js';

const history = {
  list: (limit = 3) => [{ timestamp: '3' }, { timestamp: '2' }, { timestamp: '1' }].slice(0, limit),
};
const getState = () => ({ lastCycleAt: null, running: false, watchingRestarts: ['api'] });

async function start(options) {
  const server = createStatusServer({ history, getState, logger: silentLogger, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('readiness follows polling, freshness and delivery without exposing app names', async () => {
  let time = 1000;
  let lastCheckOk = null;
  let consecutiveFailures = 0;
  const base = await start({
    host: '127.0.0.1', staleAfterMs: 1000, now: () => time,
    getState: () => ({ ...getState(), lastCycleAt: new Date(0).toISOString(), lastCheckOk }),
    getAlerts: () => ({ channels: { ops: { consecutiveFailures, sent: 0, failed: 0, pending: 0 } } }),
    history: { list: () => [{ processes: [{ name: 'api', pm_id: 0, status: 'online' }] }] },
  });
  const probe = () => fetch(base + '/readyz');
  const metrics = async () => (await fetch(base + '/metrics')).text();
  assert.equal((await probe()).status, 503);
  lastCheckOk = true;
  assert.equal((await probe()).status, 200);
  assert.match(await metrics(), /^pm2_monitor_ready 1$/m);
  time++;
  const expired = await probe();
  assert.equal(expired.status, 503);
  assert.deepEqual(await expired.json(), { ok: false, lastCheckOk: true, stale: true, deliveryOk: true });
  const health = await fetch(base + '/healthz');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).stale, true);
  const old = await metrics();
  assert.match(old, /^pm2_monitor_stale 1$/m);
  assert.doesNotMatch(old, /pm2_process_/);
  time = 1000;
  consecutiveFailures = 1;
  assert.equal((await probe()).status, 503);
  assert.match(await metrics(), /pm2_process_status/);
  consecutiveFailures = 0;
  lastCheckOk = false;
  assert.equal((await probe()).status, 503);
  lastCheckOk = true;
  assert.equal((await fetch(base + '/readyz', { method: 'HEAD' })).status, 200);
});

test('a malformed Host header does not crash the server', async () => {
  const base = await start({ host: '127.0.0.1' });
  const { port } = new URL(base);

  const reply = await new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), '127.0.0.1', () => {
      socket.write('GET /status HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n');
    });
    let data = '';
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });

  assert.match(reply, /^HTTP\/1\.1 (400|403)/);
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
});

test('status is open on loopback without a token, with limit and latest', async () => {
  const base = await start({ host: '127.0.0.1' });

  assert.equal((await (await fetch(`${base}/status`)).json()).length, 3);
  assert.deepEqual(await (await fetch(`${base}/status?limit=1`)).json(), [{ timestamp: '3' }]);
  assert.deepEqual(await (await fetch(`${base}/status/latest`)).json(), { timestamp: '3' });
  assert.equal((await fetch(`${base}/status?limit=0`)).status, 400);
  assert.equal((await fetch(`${base}/nope`)).status, 404);
  assert.equal((await fetch(`${base}/status`, { method: 'POST' })).status, 405);
});

test('a non-loopback host requires a token', async () => {
  const base = await start({ host: '0.0.0.0' });
  assert.equal((await fetch(`${base}/status`)).status, 401);
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  // App names are not shown to clients that cannot read /status.
  assert.deepEqual(await health.json(), { ok: true, lastCycleAt: null, running: false, deliveryOk: true });
});

test('healthz lists watched apps for authorized clients', async () => {
  const base = await start({ host: '0.0.0.0', token: 's3cret' });
  const health = await fetch(`${base}/healthz`, { headers: { Authorization: 'Bearer s3cret' } });
  assert.deepEqual((await health.json()).watchingRestarts, ['api']);
});

test('a configured token is checked from the Authorization header only', async () => {
  const base = await start({ host: '127.0.0.1', token: 's3cret' });
  assert.equal((await fetch(`${base}/status`)).status, 401);
  assert.equal((await fetch(`${base}/status?token=s3cret`)).status, 401);
  assert.equal((await fetch(`${base}/status`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(`${base}/status`, { headers: { Authorization: 'Bearer s3cret' } })).status, 200);
});

test('dashboard: GET / and GET /dashboard serve HTML page', async () => {
  const base = await start({ host: '127.0.0.1' });
  for (const path of ['/', '/dashboard']) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const body = await res.text();
    assert.match(body, /PM2 Monitor Dashboard/);
    assert.match(body, /stat-total/);
  }
});

test('metrics: GET /metrics serves prometheus text format', async () => {
  const customHistory = {
    list: () => [{
      timestamp: '3',
      processes: [
        { name: 'api', pm_id: 0, status: 'online', restarts: 2, cpu: 15.5, memory: 120, uptimeStartedAt: 1000 },
        { name: 'worker', pm_id: 1, status: 'errored', restarts: 5, cpu: null, memory: null, uptimeStartedAt: null },
      ],
    }],
  };
  let lastCheckOk = true;
  const base = await start({
    host: '127.0.0.1',
    history: customHistory,
    getState: () => ({ ...getState(), lastCheckOk }),
    getAlerts: () => ({ alerts: [{}, {}], channels: { Slack: { sent: 3, failed: 1, consecutiveFailures: 1, pending: 2 } } }),
  });
  const res = await fetch(`${base}/metrics`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/plain/);
  const text = await res.text();
  assert.match(text, /# TYPE pm2_monitor_up gauge/);
  // Up means the monitor answers, whether or not a check is running right now.
  assert.match(text, /^pm2_monitor_up 1$/m);
  assert.match(text, /^pm2_monitor_last_check_success 1$/m);
  assert.match(text, /^pm2_monitor_open_alerts 2$/m);
  assert.match(text, /^pm2_monitor_notifications_total\{channel="Slack",result="failed"\} 1$/m);
  assert.match(text, /^pm2_monitor_notifications_pending\{channel="Slack"\} 2$/m);
  assert.match(text, /pm2_monitor_watching_restarts 1/);
  assert.match(text, /pm2_process_status\{app="api",pm_id="0",status="online"\} 1/);
  assert.match(text, /pm2_process_status\{app="worker",pm_id="1",status="errored"\} 0/);
  assert.match(text, /pm2_process_cpu_percent\{app="api",pm_id="0"\} 15\.5/);
  assert.match(text, /pm2_process_restarts_total\{app="api",pm_id="0"\} 2/);

  // After a failed check the snapshot is old, so its values are left out.
  lastCheckOk = false;
  const stale = await (await fetch(`${base}/metrics`)).text();
  assert.match(stale, /^pm2_monitor_last_check_success 0$/m);
  assert.doesNotMatch(stale, /pm2_process_/);
  assert.equal((await (await fetch(`${base}/healthz`)).json()).deliveryOk, false);
});

test('metrics: requires token when configured on non-loopback', async () => {
  const base = await start({ host: '0.0.0.0', token: 's3cret' });
  assert.equal((await fetch(`${base}/metrics`)).status, 401);
  const ok = await fetch(`${base}/metrics`, { headers: { Authorization: 'Bearer s3cret' } });
  assert.equal(ok.status, 200);
});

test('alerts: GET /alerts needs the same authorization as /status', async () => {
  const getAlerts = () => ({ alerts: [{ app: 'api' }], incidents: [], muted: [], channels: {} });
  const open = await start({ host: '127.0.0.1', getAlerts });
  assert.deepEqual((await (await fetch(`${open}/alerts`)).json()).alerts, [{ app: 'api' }]);
  const closed = await start({ host: '0.0.0.0', getAlerts });
  assert.equal((await fetch(`${closed}/alerts`)).status, 401);
});

test('dashboard: the page may not be framed or load anything from elsewhere', async () => {
  const base = await start({ host: '127.0.0.1' });
  const policy = (await fetch(`${base}/`)).headers.get('content-security-policy');
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /frame-ancestors 'none'/);
});

test('trends: GET /status/trends returns series and validates limit', async () => {
  const processes = [{ name: 'api', pm_id: 0, cpu: 1, memory: 2 }];
  const base = await start({ host: '127.0.0.1', history: { list: (limit = 3) => Array(limit).fill({ timestamp: 't', processes }) } });
  const body = await (await fetch(`${base}/status/trends?limit=2`)).json();
  assert.deepEqual(body.series, [{ app: 'api', pm_id: 0, cpu: [1, 1], memory: [2, 2] }]);
  assert.equal((await fetch(`${base}/status/trends?limit=x`)).status, 400);
});

test('without a token, only loopback and allowed Host names may read the status', async () => {
  // fetch() does not allow setting Host.
  const get = (base, path, host) => new Promise((resolve, reject) => {
    http.get(`${base}${path}`, { headers: { Host: host } }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: body && JSON.parse(body) }));
    }).on('error', reject);
  });

  const base = await start({ host: '127.0.0.1', allowedHosts: ['monitor.example.com'] });
  for (const host of ['127.0.0.1:3031', 'LOCALHOST', '[::1]:3031', 'monitor.example.com']) {
    assert.equal((await get(base, '/status', host)).status, 200, host);
  }
  for (const path of ['/status', '/status/latest', '/status/trends', '/alerts', '/metrics']) {
    assert.equal((await get(base, path, 'evil.example:3031')).status, 403, path);
  }
  const health = await get(base, '/healthz', 'evil.example');
  assert.equal(health.status, 200);
  assert.equal(health.body.watchingRestarts, undefined);

  // A web page cannot know the token, so any Host may be used with one.
  const locked = await start({ host: '127.0.0.1', token: 's3cret' });
  assert.equal((await get(locked, '/status', 'proxy.example')).status, 401);
});
