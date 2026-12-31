import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createStatusServer } from '../src/server.js';
import { createSettings } from '../src/settings.js';
import { createHub, pushAgent } from '../src/federation.js';
import { checkDependencies } from '../src/extensions.js';
import { serviceLevels } from '../src/service-levels.js';
import { createPlatform } from '../src/platform.js';
import { createIncidents } from '../src/incidents.js';
import { loadConfig } from '../src/config.js';
import { proc, setup } from './helpers.js';

const getConfig = (platform = {}) => loadConfig({ DRY_RUN: 'true', PLATFORM: JSON.stringify(platform) }).config;
async function listen(t, server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return 'http://127.0.0.1:' + server.address().port;
}
async function dir(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pm2-v5-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}
test('SLO accounts for recovery intervals, observed budget, UTC boundaries and persistence', () => {
  const config = getConfig({ slo: { api: 99 } });
  const s = serviceLevels(config),
    now = Date.UTC(2026, 0, 31, 18);
  [true, false, true, false, true].forEach((ok, i) =>
    s.observe('api', { at: now + i * 1000, memory: 10, cpu: 3 }, ok, true),
  );
  const clone = serviceLevels(config);
  clone.restore(JSON.parse(JSON.stringify(s.save())));
  const [q] = clone.report(now);
  assert.equal(q.monthly.uptime, 60);
  assert.equal(q.monthly.mttrMs, 1000);
  assert.equal(q.monthly.mtbfMs, 2000);
  assert.equal(q.monthly.critical, 2);
  assert.equal(q.budget.remaining, -1.95);
  assert.equal(q.atRisk, true);
  assert.equal(clone.report(now, '2026-02')[0].monthly.uptime, null);
});

test('weekly changes and capacity hints use available readings only', () => {
  const s = serviceLevels(getConfig({ allocationMB: { api: 1024 } })),
    now = Date.UTC(2026, 1, 2);
  for (let i = 0; i < 32; i++) s.observe('api', { at: now - (31 - i) * 86400000, cpu: 5, memory: 100 + i }, true);
  const [q] = s.report(now);
  assert.equal(q.weekly.memoryGrowing, true);
  assert.ok(q.reviewMB > 0);
});

test('monthly rollover sends once', async () => {
  const t = setup({ env: { REPORTS: 'monthly' }, processes: [proc('api', 0)] });
  await t.monitor.runCycle();
  t.advance(31 * 86400000);
  await t.monitor.runCycle();
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['Monthly SLA Report']);
});

test('new options reject unsafe endpoints, bad schemas and reused agent credentials', () => {
  for (const value of [
    { agent: { name: 'alpha', url: 'http://example.org', key: 'x'.repeat(32) } },
    { agents: { a: { key: 'x'.repeat(24) }, b: { key: 'x'.repeat(24) } } },
    { slo: { x: 110 } },
    { checks: { foo: { type: 'api', url: 'ftp://example.org' } } },
    { checks: { bar: { type: 'mysql', url: 'mysql://localhost', sql: 'other' } } },
  ]) {
    const { errors } = loadConfig({ DRY_RUN: 'true', PLATFORM: JSON.stringify(value) });
    assert.ok(errors.length);
    assert.doesNotMatch(errors.join(), /xxxx/);
  }
});

test('HTTP dependency checks include field, depth, lag, heartbeat and missing driver failures', async (t) => {
  const root = await dir(t);
  await fs.writeFile(path.join(root, 'ok'), '');
  const url = await listen(
    t,
    http.createServer((req, res) => {
      if (req.url === '/slow') return;
      res.end('{"ok":true,"queue":{"size":2,"lag":80}}');
    }),
  );
  const { results } = await checkDependencies(
    {
      api: { type: 'api', url, field: 'ok', equals: true },
      queue: { type: 'queue', url, depth: 'queue.size', maxDepth: 5, lag: 'queue.lag', maxLag: 10 },
      cron: { type: 'cron', file: 'ok', maxAge: 60 },
      missing: { type: 'postgres', url: 'postgres://127.0.0.1:1/private' },
      timeout: { type: 'api', url: url + '/slow', timeout: 100 },
    },
    root,
  );
  assert.deepEqual(
    results.map((r) => r.ok),
    [true, false, true, false, false],
  );
  assert.doesNotMatch(JSON.stringify(results), /private/);
});

test('hub accepts one authenticated aggregate, rejects stale/replayed posts and sanitizes history', async (t) => {
  let at = Date.now();
  const key = 'a'.repeat(32),
    hub = createHub({ alpha: { key, timeoutSeconds: 10, group: 'ops', tags: ['a'] } }, () => at);
  const base = await listen(t, createStatusServer({ token: 'read', platform: { hub, ingest: hub.ingest } }));
  const opts = { url: base, key, name: 'alpha' };
  await assert.rejects(pushAgent({ ...opts, key: 'wrong' }, [], [], 0, at));
  await pushAgent(opts, [proc('web', 0)], [{ id: 'one', app: 'web', start: at, log: 'PRIVATE' }], 1, at);
  await assert.rejects(pushAgent(opts, [], [], 0, at));
  const peers = await (await fetch(base + '/fleet', { headers: { Authorization: 'Bearer read' } })).json();
  assert.equal(peers[0].online, 1);
  assert.equal(peers[0].incidents[0].app, 'web');
  assert.doesNotMatch(JSON.stringify(peers), /PRIVATE|aaaaaaa/);
  at += 11000;
  assert.equal(hub.status()[0].lost, true);
  assert.equal(hub.status()[0].ready, null);
});

test('admin settings enforce role, validation, version conflict, persistence and rollback', async (t) => {
  const root = await dir(t);
  const config = getConfig();
  config.web.admin = 'admin';
  const file = path.join(root, 'settings');
  const settings = await createSettings(config, file, true, async () => true);
  const base = await listen(t, createStatusServer({ admin: 'admin', token: 'read', platform: { settings } }));
  const call = (token, body) =>
    fetch(base + '/admin/settings', {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    });
  assert.equal((await call('read')).status, 403);
  const values = (await (await call('admin')).json()).values;
  const input = {
    revision: 0,
    actor: 'operator',
    action: 'save',
    values: { ...values, cpu: 60, apps: { api: { cpu: 30 } } },
  };
  assert.equal((await call('admin', { ...input, values: { ...values, token: 'x' } })).status, 400);
  assert.equal((await call('admin', input)).status, 200);
  assert.equal(config.appThresholds.get('api').cpu, 30);
  assert.equal((await call('admin', input)).status, 400);
  assert.equal((await call('admin', { ...input, revision: 1, action: 'rollback', id: 0 })).status, 200);
  assert.equal(config.thresholds.cpu, values.cpu);
  const saved = await createSettings(config, file, true, async () => true);
  assert.equal(saved.view().entries.length, 2);
  assert.doesNotMatch(JSON.stringify(saved.view()), /admin/);
});

test('recovery requires uninterrupted failures for same PID and no acknowledgment during reservation', async () => {
  const config = getConfig({ repair: ['api'], failures: 2 });
  let restarts = 0;
  const tracker = createIncidents({
    config,
    now: Date.now,
    readLog: null,
    version: () => null,
    send: async () => true,
    persist: async () => {},
    restart: async () => restarts++,
    reserve: async (data) => {
      data.records[0].owner = 'on-call';
    },
  });
  const tick = (pid) =>
    tracker.observe(
      [proc('api', 0, { pid })],
      [{ app: 'api', type: 'http', ok: false, detail: 'failed' }],
      {},
      () => false,
    );
  await tick(100);
  await tick(101);
  assert.equal(tracker.view().audit.length, 0);
  tracker.interrupt();
  await tick(101);
  assert.equal(tracker.view().audit.length, 0);
  await tick(101);
  assert.equal(restarts, 0);
});

test('official MCP client negotiates stdio and calls all ten read-only tools', async (t) => {
  const root = await dir(t);
  const config = getConfig({ slo: { api: 99.9 } });
  const p = await createPlatform({ config, dir: root, persist: false, send: async () => true, originalEnv: {} });
  await p.observe([proc('api', 1)], [], {}, () => false);
  const server = createStatusServer({
    platform: p,
    host: '127.0.0.1',
    token: 'read',
    history: { list: () => [{ processes: [proc('api', 1)] }] },
    getState: () => ({ lastCheckOk: true, lastCycleAt: new Date().toISOString() }),
    getOperations: p.view,
  });
  await listen(t, server);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['bin.js', 'mcp'],
    env: {
      ...process.env,
      PM2_MONITOR_DIR: root,
      HOST: '127.0.0.1',
      PORT: String(server.address().port),
      STATUS_TOKEN: 'read',
    },
  });
  const client = new Client({ name: 'monitor-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 10);
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    const response = await client.callTool({ name: tool.name, arguments: {} });
    assert.ok(!response.isError, tool.name);
  }
  await assert.rejects(client.callTool({ name: 'restart', arguments: {} }));
});
