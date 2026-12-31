import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { loadConfig } from '../src/config.js';
import { createIncidents, scheduled } from '../src/incidents.js';
import { createStatusServer } from '../src/server.js';
import { createMonitorState } from '../src/state.js';
import { lockMonitor, openArchive } from '../src/storage.js';
import { createNotifier } from '../src/notifier.js';
import { redact, deliver } from '../src/delivery.js';
import { infrastructure, probe } from '../src/host.js';
import { proc, silentLogger, setup } from './helpers.js';

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm2-platform-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return path.join(dir, 'state');
}

test('PLATFORM rejects dangerous targets, invalid options, duplicate credentials and dependency cycles', () => {
  for (const settings of [{ repair:['all'] }, { repair:['api'] }, { foo:true }, { dependencies:{ a:'b', b:'a' } },
    { tcp:{ x:'host:65536' } }, { maintenance:{ a:'Monday' } }, { channels:[{ type:'telegram', token:'secret' }] }]) {
    const { errors } = loadConfig({ DRY_RUN:'true', PLATFORM:JSON.stringify(settings) });
    assert.ok(errors.length);
    assert.doesNotMatch(errors.join(''), /secret/);
  }
  assert.ok(loadConfig({ DRY_RUN:'true', STATUS_TOKEN:'same', ADMIN_TOKEN:'same' }).errors.length);
});

function manager(options = {}) {
  const time = { value: Date.UTC(2026, 0, 5, 10), tag:'1' };
  const actions = [];
  const config = loadConfig({ DRY_RUN:'true' }).config;
  config.platform = { repair:['api'], failures:2, cooldownMinutes:1, maxRestarts:1, public:{ api:'Checkout' },
    escalate:[{ minutes:1, channel:'urgent' }] };
  const tracker = createIncidents({ config, now:() => time.value, load:async () => null, version:() => time.tag,
    persist:async () => {}, reserve:async () => { actions.push('reserve'); }, restart:async () => { actions.push('restart'); },
    send:async a => { actions.push(a.title); return true; }, ...options });
  const tick = (ok = false, group = [proc('api', 2)]) => tracker.observe(group,
    [{ app:'api', type:'http', ok, detail:'HTTP 503', ms:20 }], {}, () => false);
  return { actions, tracker, tick, time, config };
}

test('reserve before repair, cap retries, escalate once, and announce recovery', async () => {
  const { tick, actions, time, tracker } = manager();
  await tick();
  assert.deepEqual(actions, []);
  time.value += 60000;
  await tick();
  assert.deepEqual(actions, ['Escalation','reserve','restart']);
  time.value += 61000;
  await tick();
  await tick();
  await tick();
  assert.equal(actions.filter(a => a === 'restart').length,1);
  assert.equal(actions.filter(a => a === 'Automatic Recovery Paused').length,1);
  await tick(true);
  assert.equal(actions.at(-1),'Escalation Resolved');
  const status = tracker.publicStatus()[0];
  assert.equal(status.name,'Checkout');
  assert.equal(status.status,'online');
  assert.deepEqual(status.history[0], { date:'2026-01-05', ok:1, total:6 });
  assert.doesNotMatch(JSON.stringify(status),/api|HTTP|owner|pid/);
});

test('acknowledgment and unavailable audit storage prevent automation', async () => {
  const t = manager();
  await t.tick();
  assert.equal(await t.tracker.acknowledge(t.tracker.view().incidents[0].id, '담당자'),true);
  t.time.value += 60000;
  await t.tick();
  assert.deepEqual(t.actions,[]);
  const noDisk = manager({ reserve:async () => { throw new Error('full'); } });
  await noDisk.tick();
  await noDisk.tick();
  assert.deepEqual(noDisk.actions,['Automatic Recovery Failed']);
  const multi = manager();
  for (let i = 0; i < 3; i++) await multi.tick(false,[proc('api',1),proc('api',2)]);
  assert.deepEqual(multi.actions,[]);
});

test('deployment changes retain before and after samples and report a regression', async () => {
  const { tick, time, tracker, actions } = manager();
  await tick(true);
  time.tag = '2';
  for (let i = 0; i < 10; i++) await tick(true,[proc('api', 2, { cpu:40 })]);
  const [item] = tracker.view().deployments;
  assert.equal(item.before.cpu,1);
  assert.equal(item.summary.cpu,40);
  assert.deepEqual(actions,['Deployment Regression']);
});

test('scheduled maintenance and upstream failure group HTTP symptoms', async () => {
  assert.equal(scheduled({ maintenance:{ '*':'1-5 09:00-11:00' } }, 'api', Date.UTC(2026,0,5,10), 'UTC'),true);
  const t = setup({ env:{ HTTP_CHECKS:'{"db":"http://localhost/db","api":"http://localhost/api"}',
    PLATFORM:'{"dependencies":{"api":"db"},"runbooks":{"db":"https://example.org/db"}}' },
    processes:[proc('db',0),proc('api',1)], checkHttp:async () => ({ ok:false, detail:'HTTP 503' }) });
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(),['HTTP Check Failed']);
  assert.match(t.sent[0].message,/affected: api.*\nRunbook: https/);
});

test('host thresholds, disk forecast, log growth and TCP checks', async t => {
  const server = net.createServer(socket => socket.end());
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  assert.equal(await probe('127.0.0.1:' + server.address().port,false),true);
  const host = { cpu:99, daemon:2, boot:120000 };
  const previous = { files:{ api:0 }, disks:{ '/':[[0,30],[3600000,20]] }, host:{ daemon:1, boot:0 } };
  const { results } = await infrastructure({ cpu:80, diskHours:4, logs:{ api:'test' } }, host, previous,
    [{ type:'disk', path:'/', free:10 }],7200000,async () => 60*1048576);
  assert.equal(results.filter(c => !c.ok).length,5);
});

test('redaction and custom transports do not leak tokens or interpolate JSON as code', async () => {
  const masked = redact('password=secret Bearer hidden test@example.org 010-1234-5678');
  assert.doesNotMatch(masked,/secret|hidden|example|5678/);
  const posts = [];
  const alert = { app:'a', title:'Alert', level:'danger', message:'"payload"' };
  for (const type of ['custom','gotify','teams','telegram','ntfy']) {
    await deliver({ type, url:'https://example.org', template:{ body:'{{message}}' }, token:'123:abc', chat:'id' },
      alert,async (...args) => posts.push(args),{});
  }
  assert.equal(posts[0][1].body,alert.message);
  assert.equal(posts[1][1].priority,8);
  assert.equal(posts[3][1].chat_id,'id');
  assert.equal(typeof posts[4][1],'string');
  const notifier = createNotifier({ channels:[{ name:'demo', type:'teams', url:'https://example.org' }],
    language:'ko', post:async (url,payload) => posts.push(payload), logger:silentLogger });
  await notifier.send({ ...alert,title:'HTTP Check Failed',message:'token=secret' });
  assert.match(posts.at(-1).text,/점검 실패/);
  assert.doesNotMatch(posts.at(-1).text,/secret/);
});

test('exclusive lock and recovery of corrupted JSON state', async t => {
  const file = await temp(t);
  const release = await lockMonitor(file + '.lock');
  await assert.rejects(lockMonitor(file + '.lock'),/locked/);
  release();
  const store = createMonitorState({ file, logger:silentLogger });
  await store.save({ version:1, knownApps:{ api:1 } });
  await fs.writeFile(file,'{');
  assert.deepEqual((await store.load()).knownApps,{ api:1 });
});

test('SQLite migration, retention, aggregation and explicit per-channel replay', async t => {
  if (!await import('node:sqlite').catch(() => null)) return t.skip('SQLite unavailable');
  let db;
  t.after(() => db?.close());
  db = await openArchive(await temp(t), 2);
  const snapshot = { timestamp:new Date().toISOString(), processes:[proc('api',1)] };
  db.migrate([snapshot, snapshot, { ...snapshot,timestamp:'2001-01-01T00:00:00Z' }]);
  assert.equal(db.list(10).length,1);
  assert.equal(db.aggregate('hour')[0].availability,1);
  assert.equal(db.aggregate('day')[0].cpu,1);
  await db.archive('test',{ title:'failed' });
  assert.equal(await db.replay(1,{ send:async a => a.only === 'test' }),true);
  assert.deepEqual(db.failures(),[]);
});

test('SSE, public allowlist, admin separation, dashboard scripts and rate limiting', async t => {
  const server = createStatusServer({ token:'reader', admin:'admin', getState:() => ({ lastCheckOk:true }),
    acknowledge: async (id, owner) => id === 'item' && owner === 'ops', publicStatus:() => [{ name:'Demo',status:'online' }], rate:10 });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  for (const route of ['/console','/public']) {
    const html = await (await fetch(base + route)).text();
    assert.doesNotThrow(() => new Function(html.split('<script>')[1].split('</script>')[0]));
  }
  assert.equal((await (await fetch(base + '/public.json')).json())[0].status,'online');
  const ack = token => fetch(base + '/admin/ack',{ method:'POST',headers:{ Authorization:'Bearer ' + token },body:'{"id":"item","owner":"ops"}' });
  assert.equal((await ack('reader')).status,403);
  assert.equal((await ack('admin')).status,200);
  assert.equal((await fetch(base + '/events')).status,401);
  const stream = await fetch(base + '/events',{ headers:{ Authorization:'Bearer reader' }, signal:AbortSignal.timeout(5000) });
  const reader = stream.body.getReader();
  await reader.read();
  server.emit('snapshot');
  assert.match(new TextDecoder().decode((await reader.read()).value), /refresh/);
  await reader.cancel();
  for (let i = 0; i < 3; i++) await fetch(base + '/healthz');
  assert.equal((await fetch(base + '/healthz')).status,429);
});
