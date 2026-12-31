import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHistory } from '../src/history.js';
import { loadConfig } from '../src/config.js';
import { checkHttp, readDisk, createFleetReader } from '../src/probes.js';
import { createStatusServer } from '../src/server.js';
import { DASHBOARD_HTML } from '../src/dashboard.js';
import { setup, proc, memoryState } from './helpers.js';

test('target configuration rejects unsafe or malformed settings without logging tokens', () => {
  for (const env of [
    { HTTP_CHECKS: '{"api":"file:///secret"}' },
    { HTTP_CHECKS: '{"api":"https://secret@example.org"}' },
    { MONITOR_PEERS: '{"a":{"url":"https://example.org/path","token":"secret"}}' },
    { MONITOR_PEERS: 'secret' }, { HTTP_CHECK_TIMEOUT_MS: '-1' }, { DISK_MIN_FREE_PERCENT: '101' },
    { REPORTS: 'monthly' }, { REQUIRED_APPS: 'pm2-monitor' }, { ANOMALY_SIGMA: '2', MAX_HISTORY: '10' },
  ]) {
    const { errors } = loadConfig({ DRY_RUN: 'true', ...env });
    assert.ok(errors.length);
    assert.doesNotMatch(errors.join(), /secret/);
  }
});

test('required apps alert from startup, survive restarts and replace App Removed', async () => {
  const options = { env: { REQUIRED_APPS: 'api,api' }, monitorState: memoryState() };
  const first = setup(options);
  await first.monitor.runCycle();
  assert.deepEqual(first.titles(), ['Required App Missing']);
  const t = setup(options);
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), []);
  assert.equal(t.monitor.getAlerts().alerts[0].app, 'api');
  t.state.processes = [proc('api', 0)];
  await t.monitor.runCycle();
  t.state.processes = [];
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['Required App Present', 'Required App Missing']);
  assert.equal(t.monitor.getOperations().timeline.length, 3);
});

test('HTTP and disk conditions retry, respect mute, recover and keep private URLs out of state', async () => {
  let ok = false;
  let calls = 0;
  const monitorState = memoryState();
  const t = setup({
    env: { HTTP_CHECKS: '{"api":"https://example.org/secret"}', DISK_PATHS: '/' },
    processes: [proc('api', 0)], monitorState, deliver: false,
    checkHttp: async () => { calls++; return { ok, detail: ok ? 'HTTP 200' : 'HTTP 503' }; },
    readDisk: async () => ok ? 10 : 9,
  });
  await t.monitor.runCycle();
  t.state.deliver = true;
  await t.monitor.runCycle();
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['HTTP Check Failed', 'Disk Space Alert', 'HTTP Check Failed', 'Disk Space Alert']);
  t.state.muted.set('api', t.state.clock + 500);
  ok = true;
  await t.monitor.runCycle();
  assert.equal(calls, 3);
  assert.equal(t.sent.at(-1).title, 'Disk Space Recovered');
  assert.equal(t.sent.at(-1).severity, 'warning');
  t.advance(501);
  await t.monitor.runCycle();
  assert.equal(t.sent.at(-1).title, 'HTTP Check Recovered');
  assert.doesNotMatch(JSON.stringify([t.sent, monitorState.box.saved, t.monitor.getOperations()]), /secret/);
});

test('held disk warnings survive a restart and keep monitor-wide routing', async () => {
  const options = {
    env: { DISK_PATHS: '/', CRON_TIMEZONE: 'UTC', BUSINESS_HOURS: '1-5 15:00-18:00' },
    monitorState: memoryState(), readDisk: async () => null,
  };
  const first = setup(options);
  await first.monitor.runCycle();
  assert.deepEqual(first.titles(), []);
  const t = setup(options);
  t.advance(3600000);
  await t.monitor.runCycle();
  assert.equal(t.sent[0].title, 'Off-Hours Summary');
  assert.equal(t.sent[0].apps, null);
  assert.match(t.sent[0].message, /Disk Space Alert/);
});

test('anomalies require a baseline and consecutive samples, then recover', async () => {
  const t = setup({
    env: { ANOMALY_SIGMA: '4' }, history: createHistory({ maxEntries: 20 }),
    processes: [proc('api', 1)],
  });
  for (let i = 0; i < 20; i++) await t.monitor.runCycle();
  t.state.processes = [proc('api', 1, { cpu: 40, memory: 125 })];
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), []);
  await t.monitor.runCycle();
  for (let i = 0; i < 22; i++) await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['CPU Anomaly', 'Memory Anomaly']);
  t.state.processes = [proc('api', 1)];
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['CPU Anomaly', 'Memory Anomaly', 'CPU Anomaly Cleared', 'Memory Anomaly Cleared']);
});

test('daily and Monday reports persist incomplete periods and retry failed deliveries', async () => {
  const options = { env: { REPORTS: 'daily,weekly', CRON_TIMEZONE: 'UTC' }, monitorState: memoryState() };
  const first = setup({ ...options, processes: [proc('api', 1)] });
  await first.monitor.runCycle();
  first.state.fail = new Error('PM2 offline');
  await first.monitor.runCycle();
  const t = setup({ ...options, processes: [proc('api', 1)], deliver: false });
  t.advance(7 * 86400000);
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['Monitoring Recovered', 'Daily Operations Report', 'Weekly Operations Report']);
  assert.match(t.sent.at(-1).message, /2026-01-05 .*2 checks, 50.00% healthy, 1 outage starts, 1 PM2 read failures.*50.0 MB/);
  t.state.deliver = true;
  await t.monitor.runCycle();
  await t.monitor.runCycle();
  assert.equal(t.sent.length, 6);
});

async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('real HTTP probes reject redirects and timeouts, disk probes handle unreadable paths', async (t) => {
  const url = await listen(t, http.createServer((req, res) => {
    if (req.url === '/hang') return;
    if (req.url === '/redirect') res.writeHead(302, { Location: '/' });
    res.end('secret');
  }));
  assert.equal((await checkHttp(url, 2000)).ok, true);
  assert.equal((await checkHttp(url + '/redirect', 2000)).ok, false);
  assert.equal((await checkHttp(url + '/hang', 100)).ok, false);
  assert.ok(Number.isFinite(await readDisk('.')));
  assert.equal(await readDisk('./no-such-directory-here'), null);
});

test('fleet summaries authenticate peers, isolate failures and expose no peer credentials', async (t) => {
  const url = await listen(t, createStatusServer({
    token: 'secret', getState: () => ({ lastCycleAt: null, lastCheckOk: true }),
    history: { list: () => [{ processes: [proc('private', 1)] }] },
  }));
  const getFleet = createFleetReader(new Map([['east', { url, token: 'secret' }], ['west', { url }]]));
  const hub = await listen(t, createStatusServer({ token: 'central', getFleet }));
  for (const path of ['/fleet', '/operations', '/overview']) {
    assert.equal((await fetch(hub + path)).status, 401);
  }
  const response = await fetch(hub + '/fleet', { headers: { Authorization: 'Bearer central' } });
  assert.deepEqual(await response.json(), [
    { name: 'east', ready: true, online: 1, total: 1, problems: 0, lastCycleAt: null, cpu: 1, memory: 50 },
    { name: 'west', ready: null },
  ]);
  assert.equal(getFleet(), getFleet());
  assert.doesNotThrow(() => new Function(DASHBOARD_HTML.split('<script>')[1].split('</script>')[0]));
});
