import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryState, proc, setup } from './helpers.js';
import { formatDuration } from '../src/monitor.js';

const MINUTE = 60 * 1000;

test('the first check only records restart counts as a baseline', async () => {
  const t = setup({ processes: [proc('api', 0, { restarts: 7 })] });
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), []);
});

test('a restart is reported and confirmed once the app is stable', async () => {
  const t = setup({ processes: [proc('api', 0), proc('api', 1)] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1 }), proc('api', 1, { restarts: 2 })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Successful']);
  assert.match(t.sent[0].message, /Detected 3 restart\(s\) of 'api' \(instance 0, 1\)/);
  assert.match(t.sent[0].message, /since the last check/);
  assert.match(t.sent[1].message, /\(CPU avg: 1%, Memory total: 100MB\)/);
});

test('unknown usage is left out of the recovery message, not counted as 0', async () => {
  const t = setup({ env: { INCIDENT_STABLE_MS: '0' }, processes: [proc('api', 0), proc('api', 1)] });
  await t.monitor.runCycle();

  t.state.processes = [
    proc('api', 0, { restarts: 1, cpu: null, memory: null }),
    proc('api', 1, { restarts: 1, cpu: 40, memory: 100 }),
  ];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();
  assert.match(t.sent[1].message, /\(CPU avg: 40% \(1 unknown\), Memory total: 100MB \(1 unknown\)\)/);

  t.state.processes = [
    proc('api', 0, { restarts: 2, cpu: null, memory: null }),
    proc('api', 1, { restarts: 2, cpu: null, memory: null }),
  ];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();
  assert.match(t.sent.at(-1).message, /\(CPU avg: unknown, Memory total: unknown\)/);
});

test('a restart that keeps crashing is reported as failed', async () => {
  const t = setup({ env: { RECHECK_MAX_ATTEMPTS: '3' }, processes: [proc('api', 0)] });
  await t.monitor.runCycle();

  let restarts = 1;
  t.state.processes = [proc('api', 0, { restarts })];
  // Online at every poll, but restarting in between: not stable.
  t.state.beforePoll = () => {
    restarts += 1;
    t.state.processes = [proc('api', 0, { restarts })];
  };
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Failed']);
  assert.match(t.sent[1].message, /restarted 3 more time\(s\)/);
});

test('an errored instance fails the restart watch immediately', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1, status: 'errored' })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Failed']);
  assert.equal(t.state.clock, Date.UTC(2026, 0, 5, 14, 1, 5)); // one 5s poll, not 12
});

test('a crash loop does not repeat restart alerts within the reminder interval', async () => {
  const t = setup({ env: { RECHECK_MAX_ATTEMPTS: '2' }, processes: [proc('api', 0)] });
  await t.monitor.runCycle();

  for (let i = 1; i <= 5; i += 1) {
    t.state.processes = [proc('api', 0, { restarts: i * 3, status: 'errored' })];
    t.advance(MINUTE);
    await t.monitor.runCycle();
    await t.monitor.idle();
  }
  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Failed']);

  // PM2 gave up restarting. "Restart Failed" already said `errored`, so the
  // lasting state is not reported again until its reminder is due.
  t.advance(MINUTE);
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Failed']);
  t.advance(30 * MINUTE);
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Failed', 'Process Still Down']);
});

test('a changed status after Restart Failed is still reported', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1, status: 'errored' })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  t.state.processes = [proc('api', 0, { restarts: 1, status: 'stopped' })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0, { restarts: 1 })];
  t.advance(MINUTE);
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Failed', 'Process Status Alert', 'App Recovered']);
});

test('an app that restarts again after it was reported stable is one incident', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  await t.monitor.runCycle();

  // Restarts about once a minute, but is online at every poll of the watch.
  for (let i = 1; i <= 6; i += 1) {
    t.state.processes = [proc('api', 0, { restarts: i })];
    t.advance(MINUTE);
    await t.monitor.runCycle();
    await t.monitor.idle();
  }
  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Successful', 'Process Restart Detected']);
  assert.match(t.sent[2].message, /restarted again 1m after it was reported stable/);
  assert.match(t.sent[2].message, /2 restart\(s\) since this incident started/);
  assert.match(t.sent[2].message, /until it stays up for 10m/);

  // Stable from the last watch poll on: recovered once 10 minutes have passed, not before.
  for (let i = 0; i < 9; i += 1) {
    t.advance(MINUTE);
    await t.monitor.runCycle();
  }
  assert.equal(t.titles().length, 3);
  t.advance(MINUTE);
  await t.monitor.runCycle();
  assert.equal(t.titles().at(-1), 'App Recovered');
  assert.match(t.sent.at(-1).message, /stayed up for 10m after 6 restart\(s\)/);
});

test('a restart after the stable period is a new incident', async () => {
  const t = setup({ env: { INCIDENT_STABLE_MS: String(5 * MINUTE) }, processes: [proc('api', 0)] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1 })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();
  for (let i = 0; i < 6; i += 1) {
    t.advance(MINUTE);
    await t.monitor.runCycle();
  }

  t.state.processes = [proc('api', 0, { restarts: 2 })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Successful', 'Process Restart Detected', 'Restart Successful']);
  assert.doesNotMatch(t.sent[2].message, /again|since this incident started/);
});

test('an undelivered relapse alert is retried at the next restart', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1 })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  t.state.deliver = false;
  t.state.processes = [proc('api', 0, { restarts: 2 })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  t.state.deliver = true;
  t.state.processes = [proc('api', 0, { restarts: 3 })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Successful', 'Process Restart Detected', 'Process Restart Detected']);
  assert.match(t.sent[3].message, /restarted again/);
});

test('a lasting problem is reported once, reminded, and resolved', async () => {
  const t = setup({ env: { ALERT_REPEAT_MS: String(30 * MINUTE) }, processes: [proc('api', 0, { status: 'stopped' })] });

  for (let i = 0; i < 31; i += 1) {
    await t.monitor.runCycle();
    t.advance(MINUTE);
  }
  t.state.processes = [proc('api', 0)];
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), ['Process Status Alert', 'Process Still Down', 'Process Back Online']);
  assert.match(t.sent[1].message, /ongoing for 30m/);
  assert.match(t.sent[2].message, /online again after 31m/);
});

test('a status change while down is reported as a new alert', async () => {
  const t = setup({ processes: [proc('api', 0, { status: 'stopping' })] });
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0, { status: 'errored' })];
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), ['Process Status Alert', 'Process Status Alert']);
  assert.match(t.sent[1].message, /errored/);
});

test('high CPU must last for RESOURCE_ALERT_SAMPLES checks before alerting', async () => {
  const t = setup({ processes: [proc('api', 0, { cpu: 95 })] });

  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), []);

  await t.monitor.runCycle();
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['High CPU Usage']);

  t.state.processes = [proc('api', 0, { cpu: 10 })];
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['High CPU Usage', 'CPU Usage Back to Normal']);
});

test('an unknown resource sample does not clear an open alert', async () => {
  const t = setup({ processes: [proc('api', 0, { cpu: 95, memory: 800 })] });
  await t.monitor.runCycle();
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['High CPU Usage', 'High Memory Usage']);

  t.state.processes = [proc('api', 0, { cpu: null, memory: null })];
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['High CPU Usage', 'High Memory Usage']);

  t.state.processes = [proc('api', 0, { cpu: 10, memory: 50 })];
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['High CPU Usage', 'High Memory Usage', 'CPU Usage Back to Normal', 'Memory Usage Back to Normal']);
});

test('an unknown CPU sample does not reset the breach streak', async () => {
  const t = setup({ processes: [proc('api', 0, { cpu: 95 })] });
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0, { cpu: null })];
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0, { cpu: 95 })];
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['High CPU Usage']);
});

test('a short CPU spike does not produce a recovery message', async () => {
  const t = setup({ processes: [proc('api', 0, { cpu: 95 })] });
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0, { cpu: 10 })];
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), []);
});

test('high memory alerts with the configured threshold', async () => {
  const t = setup({ env: { RESOURCE_ALERT_SAMPLES: '1', MEMORY_THRESHOLD_MB: '100' }, processes: [proc('api', 3, { memory: 120.5 })] });
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['High Memory Usage']);
  assert.match(t.sent[0].message, /`120.5MB` \(threshold 100MB\)/);
});

test('PM2 failures are reported once and their recovery is reported', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  t.state.fail = new Error('pm2 not found');

  const first = await t.monitor.runCycle();
  await t.monitor.runCycle();
  t.state.fail = null;
  await t.monitor.runCycle();

  assert.equal(first.ok, false);
  assert.deepEqual(t.titles(), ['Monitoring Failed', 'Monitoring Recovered']);
});

test('an alert whose delivery failed is retried on the next check', async () => {
  const t = setup({ processes: [proc('api', 0, { status: 'stopped' })], deliver: false });

  await t.monitor.runCycle();
  t.state.deliver = true;
  await t.monitor.runCycle();
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), ['Process Status Alert', 'Process Status Alert']);
});

test('overlapping checks are skipped', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  const [a, b] = await Promise.all([t.monitor.runCycle(), t.monitor.runCycle()]);
  assert.equal(a.ok, true);
  assert.equal(b.skipped, true);
});

test('stop lets a running check finish and skips later ones', async () => {
  const t = setup({ processes: [proc('api', 0, { status: 'errored' })] });
  let finished = false;
  t.monitor.runCycle().then(() => { finished = true; });
  await t.monitor.stop();
  assert.equal(finished, true);
  assert.deepEqual(t.titles(), ['Process Status Alert']);

  assert.equal((await t.monitor.runCycle()).skipped, true);
});

test('a removed app is reported once and its alerts are closed', async () => {
  const t = setup({ processes: [proc('api', 0, { status: 'stopped' }), proc('api', 1, { status: 'stopped' })] });
  await t.monitor.runCycle();
  t.state.processes = [];
  await t.monitor.runCycle();
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0, { status: 'stopped' })];
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), ['Process Status Alert', 'Process Status Alert', 'App Removed', 'Process Status Alert']);
  assert.match(t.sent[2].message, /'api' \(2 instance\(s\)\) is no longer in the PM2 process list/);
});

test('scaling an app down is not reported as removed', async () => {
  const t = setup({ processes: [proc('api', 0), proc('api', 1), proc('web', 2)] });
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0), proc('web', 2)];
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), []);
});

test('an undelivered App Removed is retried, unless the app comes back first', async () => {
  const t = setup({ processes: [proc('api', 0), proc('web', 1)] });
  await t.monitor.runCycle();

  t.state.processes = [];
  t.state.deliver = false;
  await t.monitor.runCycle();
  t.state.deliver = true;
  t.state.processes = [proc('web', 1)];
  await t.monitor.runCycle();
  await t.monitor.runCycle();

  // Both removals failed to send; web came back before the retry, api did not.
  assert.deepEqual(t.sent.map((alert) => `${alert.title}:${alert.app}`), ['App Removed:api', 'App Removed:web', 'App Removed:api']);
});

test('an app that leaves during a restart watch is reported only by Restart Failed', async () => {
  const t = setup({ env: { RECHECK_MAX_ATTEMPTS: '2' }, processes: [proc('api', 0)] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1 })];
  t.state.beforePoll = () => { t.state.processes = []; };
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();
  t.state.beforePoll = null;
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Failed']);
  assert.match(t.sent[1].message, /no longer in the PM2 process list/);
});

test('IGNORE_STATUSES silences a status and clears an open alert', async () => {
  const t = setup({ env: { IGNORE_STATUSES: 'stopped' }, processes: [proc('api', 0, { status: 'stopped' })] });
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), []);

  t.state.processes = [proc('api', 0, { status: 'errored' })];
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0, { status: 'stopped' })];
  await t.monitor.runCycle();
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), ['Process Status Alert', 'Process Status Cleared']);
  assert.match(t.sent[1].message, /now `stopped`, which IGNORE_STATUSES excludes/);
});

test('an instance in an ignored status does not fail a restart watch', async () => {
  const t = setup({ env: { IGNORE_STATUSES: 'stopped' }, processes: [proc('api', 0), proc('api', 1, { status: 'stopped' })] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1 }), proc('api', 1, { status: 'stopped' })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Successful']);
  assert.match(t.sent[1].message, /1 of 2 instance\(s\) are online, the others are stopped \(ignored\)/);
  assert.match(t.sent[1].message, /Memory total: 50MB/);
});

test('an app stopped during its restart watch ends the watch quietly', async () => {
  const t = setup({ env: { IGNORE_STATUSES: 'stopped' }, processes: [proc('api', 0)] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1 })];
  t.state.beforePoll = () => { t.state.processes = [proc('api', 0, { restarts: 1, status: 'stopped' })]; };
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), ['Process Restart Detected']);
});

test('restart alerts carry the end of the error log when RESTART_LOG_LINES is set', async () => {
  const log = '/logs/api-error-0.log';
  const t = setup({ env: { RESTART_LOG_LINES: '2' }, processes: [proc('api', 0, { errLogPath: log })] });
  t.state.logs[log] = ['old line', 'Error: boom', '    at main (app.js:1:1) ```'];
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1, status: 'errored', errLogPath: log })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Failed']);
  for (const alert of t.sent) {
    assert.match(alert.message, /Last 2 line\(s\) of the error log of instance 0:\n```\nError: boom\n {4}at main \(app\.js:1:1\) '''\n```$/);
    assert.doesNotMatch(alert.message, /old line/);
  }
});

test('the error log is off by default, and an unreadable log only drops the excerpt', async () => {
  const t = setup({ processes: [proc('api', 0, { errLogPath: '/logs/a.log' })] });
  t.state.logs['/logs/a.log'] = ['Error: boom'];
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0, { restarts: 1, errLogPath: '/logs/a.log' })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();
  assert.doesNotMatch(t.sent[0].message, /error log/);

  const u = setup({ env: { RESTART_LOG_LINES: '5' }, processes: [proc('api', 0, { errLogPath: '/missing.log' })] });
  await u.monitor.runCycle();
  u.state.processes = [proc('api', 0, { restarts: 1, errLogPath: '/missing.log' })];
  u.advance(MINUTE);
  await u.monitor.runCycle();
  await u.monitor.idle();
  assert.deepEqual(u.titles(), ['Process Restart Detected', 'Restart Successful']);
  assert.doesNotMatch(u.sent[0].message, /error log/);
});

test('a long error log is cut to fit the alert, keeping the newest lines', async () => {
  const log = '/logs/api.log';
  const t = setup({ env: { RESTART_LOG_LINES: '50' }, processes: [proc('api', 0, { errLogPath: log })] });
  t.state.logs[log] = Array.from({ length: 50 }, (_, i) => `line ${i} ${'x'.repeat(200)}`);
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0, { restarts: 1, errLogPath: log })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  const excerpt = t.sent[0].message.split('```\n')[1];
  assert.ok(excerpt.length <= 1500 + '\n```'.length);
  assert.match(excerpt, /^line 4\d x+\n/);
  assert.match(excerpt, /line 49 x+\n```$/);
});

test('the heartbeat is sent after each check that could read PM2', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  await t.monitor.runCycle();
  t.state.fail = new Error('pm2 down');
  await t.monitor.runCycle();
  t.state.fail = null;
  await t.monitor.runCycle();

  assert.equal(t.state.pings, 2);
});

test('an undelivered resolve is retried on the next check', async () => {
  const t = setup({ processes: [proc('api', 0, { status: 'stopped' })] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0)];
  t.state.deliver = false;
  await t.monitor.runCycle();
  t.state.deliver = true;
  await t.monitor.runCycle();
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), ['Process Status Alert', 'Process Back Online', 'Process Back Online']);
});

test('an undelivered Restart Failed is retried at the next failure', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1, status: 'errored' })];
  t.state.beforePoll = () => { t.state.deliver = false; };
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  t.state.beforePoll = null;
  t.state.deliver = true;
  t.state.processes = [proc('api', 0, { restarts: 2, status: 'errored' })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Failed', 'Restart Failed']);
});

test('recovery is reported when only the failure alert got through', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1, status: 'errored' })];
  t.state.deliver = false;
  t.state.beforePoll = () => { t.state.deliver = true; };
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  t.state.processes = [proc('api', 0, { restarts: 1 })];
  t.advance(MINUTE);
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Failed', 'App Recovered']);
});

test('an undelivered recovery is retried on the next check', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1 })];
  t.state.beforePoll = () => { t.state.deliver = false; };
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();

  t.state.beforePoll = null;
  t.state.deliver = true;
  await t.monitor.runCycle();
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Successful', 'App Recovered']);
});

test('restarting a stopped app is not also reported as back online', async () => {
  const t = setup({ processes: [proc('api', 0, { status: 'stopped' })] });
  await t.monitor.runCycle();

  t.state.processes = [proc('api', 0, { restarts: 1 })];
  t.advance(MINUTE);
  await t.monitor.runCycle();
  await t.monitor.idle();
  await t.monitor.runCycle();

  assert.deepEqual(t.titles(), ['Process Status Alert', 'Process Restart Detected', 'Restart Successful']);
});

test('an app can raise its own CPU and memory thresholds', async () => {
  const t = setup({
    env: { CPU_THRESHOLD: '80', MEMORY_THRESHOLD_MB: '450', RESOURCE_ALERT_SAMPLES: '1', APP_THRESHOLDS: 'api:cpu=95:memoryMb=1024' },
    processes: [proc('api', 0, { cpu: 90, memory: 800 }), proc('worker', 1, { cpu: 90, memory: 100 })],
  });
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['High CPU Usage']);
  assert.equal(t.sent[0].app, 'worker');
  assert.match(t.sent[0].message, /threshold 80%/);
});

test('saved state reports restarts that happened while the monitor was down', async () => {
  const store = memoryState();
  const first = setup({ monitorState: store, processes: [proc('api', 0, { restarts: 2 })] });
  await first.monitor.runCycle();
  await first.monitor.stop();
  assert.deepEqual(first.titles(), []);

  const second = setup({ monitorState: store, processes: [proc('api', 0, { restarts: 4 })] });
  await second.monitor.runCycle();
  await second.monitor.idle();
  assert.equal(second.titles()[0], 'Process Restart Detected');
  assert.match(second.sent[0].message, /Detected 2 restart\(s\)/);
});

test('a restored resource alert continues instead of firing again', async () => {
  const store = memoryState();
  const env = { RESOURCE_ALERT_SAMPLES: '1', CPU_THRESHOLD: '80' };
  const first = setup({ monitorState: store, env, processes: [proc('api', 0, { cpu: 90 })] });
  await first.monitor.runCycle();
  await first.monitor.stop();
  assert.deepEqual(first.titles(), ['High CPU Usage']);

  const second = setup({ monitorState: store, env, processes: [proc('api', 0, { cpu: 90 })] });
  await second.monitor.runCycle();
  assert.deepEqual(second.titles(), []);

  second.state.processes = [proc('api', 0, { cpu: 10 })];
  await second.monitor.runCycle();
  assert.deepEqual(second.titles(), ['CPU Usage Back to Normal']);
});

test('a resource breach streak survives a restart of the monitor', async () => {
  const store = memoryState();
  const env = { RESOURCE_ALERT_SAMPLES: '2', CPU_THRESHOLD: '80' };
  const first = setup({ monitorState: store, env, processes: [proc('api', 0, { cpu: 90 })] });
  await first.monitor.runCycle();
  await first.monitor.stop();
  assert.deepEqual(first.titles(), []);

  const second = setup({ monitorState: store, env, processes: [proc('api', 0, { cpu: 90 })] });
  await second.monitor.runCycle();
  assert.deepEqual(second.titles(), ['High CPU Usage']);
});

test('a restored monitoring failure is not reported as a new outage', async () => {
  const store = memoryState();
  const env = { ALERT_REPEAT_MS: '600000' };
  const first = setup({ monitorState: store, env });
  first.state.fail = new Error('pm2 down');
  await first.monitor.runCycle();
  await first.monitor.stop();
  assert.deepEqual(first.titles(), ['Monitoring Failed']);

  const second = setup({ monitorState: store, env });
  second.state.fail = new Error('pm2 down');
  await second.monitor.runCycle();
  assert.deepEqual(second.titles(), []);
  second.advance(600000);
  await second.monitor.runCycle();
  assert.deepEqual(second.titles(), ['Monitoring Still Failing']);
});

test('an open incident stays quiet when the monitor process restarts', async () => {
  const store = memoryState();
  const env = { ALERT_REPEAT_MS: '600000' };
  const first = setup({ monitorState: store, env, processes: [proc('api', 0)] });
  await first.monitor.runCycle();
  first.state.processes = [proc('api', 0, { restarts: 1, status: 'errored' })];
  first.advance(MINUTE);
  await first.monitor.runCycle();
  await first.monitor.idle();
  await first.monitor.stop();
  assert.deepEqual(first.titles(), ['Process Restart Detected', 'Restart Failed']);

  const second = setup({ monitorState: store, env, processes: [proc('api', 0, { restarts: 4, status: 'errored' })] });
  await second.monitor.runCycle();
  await second.monitor.idle();
  assert.deepEqual(second.titles(), []);
});

test('an undelivered App Removed is retried from the saved state', async () => {
  const store = memoryState();
  const first = setup({ monitorState: store, deliver: false, processes: [proc('api', 0), proc('api', 1)] });
  await first.monitor.runCycle();
  first.state.processes = [];
  await first.monitor.runCycle();
  await first.monitor.stop();
  assert.deepEqual(first.titles(), ['App Removed']);
  assert.equal(store.box.saved.removedApps.api, 2);

  const second = setup({ monitorState: store, processes: [] });
  await second.monitor.runCycle();
  assert.deepEqual(second.titles(), ['App Removed']);
  assert.equal(store.box.saved.removedApps.api, undefined);
});

test('unusable saved state is ignored and the first check stays a baseline', async () => {
  const store = memoryState({ version: 1, restartBaseline: 'nope', alerts: { bad: true }, incidents: { api: 'x' } });
  const t = setup({ monitorState: store, processes: [proc('api', 0, { restarts: 4, cpu: 99 })] });
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), []);

  const unknown = memoryState({ version: 99, restartBaseline: { 'api#0': 1 } });
  const u = setup({ monitorState: unknown, processes: [proc('api', 0, { restarts: 5 })] });
  await u.monitor.runCycle();
  assert.deepEqual(u.titles(), []);
});

test('formatDuration renders compact durations', () => {
  assert.equal(formatDuration(42 * 1000), '42s');
  assert.equal(formatDuration(5 * MINUTE), '5m');
  assert.equal(formatDuration(125 * MINUTE), '2h 5m');
  assert.equal(formatDuration(120 * MINUTE), '2h');
  assert.equal(formatDuration(24 * 60 * MINUTE), '1d');
  assert.equal(formatDuration(51 * 60 * MINUTE), '2d 3h');
});

test('an app excluded since the last run is not reported as removed', async () => {
  const saved = memoryState();
  const first = setup({ processes: [proc('api', 0), proc('web', 1)], monitorState: saved });
  await first.monitor.runCycle();

  const second = setup({ processes: [proc('web', 1)], env: { EXCLUDED_APPS: 'api' }, monitorState: saved });
  await second.monitor.runCycle();
  assert.deepEqual(second.titles(), []);
});

test('the state tells whether the last check could read PM2', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  assert.equal(t.monitor.getState().lastCheckOk, null);
  await t.monitor.runCycle();
  assert.equal(t.monitor.getState().lastCheckOk, true);
  t.state.fail = new Error('down');
  await t.monitor.runCycle();
  assert.equal(t.monitor.getState().lastCheckOk, false);
});

test('many alerts of one kind in a check are sent as one message and resolve as one', async () => {
  const apps = (status) => Array.from({ length: 6 }, (_, i) => proc(`app${i}`, i, { status }));
  const t = setup({ processes: apps('errored') });
  t.state.deliver = false;
  await t.monitor.runCycle();
  t.state.deliver = true;
  await t.monitor.runCycle(); // an undelivered group is retried
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['Process Status Alert', 'Process Status Alert']);
  assert.equal(t.sent[1].app, '6 app(s)');
  assert.match(t.sent[1].message, /^6 alerts at once:\n- app0: Instance `0` has status `errored`/);

  t.state.processes = apps('online');
  await t.monitor.runCycle();
  assert.deepEqual(t.titles().slice(2), ['Process Back Online']);
  assert.deepEqual(t.monitor.getAlerts().alerts, []);
});

test('alerts up to ALERT_GROUP_THRESHOLD, or with it off, are sent one by one', async () => {
  const processes = Array.from({ length: 6 }, (_, i) => proc(`app${i}`, i, { status: 'errored' }));
  const atLimit = setup({ processes, env: { ALERT_GROUP_THRESHOLD: '6' } });
  await atLimit.monitor.runCycle();
  assert.equal(atLimit.sent.length, 6);
  const off = setup({ processes, env: { ALERT_GROUP_THRESHOLD: '0' } });
  await off.monitor.runCycle();
  assert.equal(off.sent.length, 6);
});

test('apps that restart together are confirmed together, with one poll for all', async () => {
  const apps = (restarts) => Array.from({ length: 6 }, (_, i) => proc(`app${i}`, i, { restarts }));
  const t = setup({ processes: apps(0) });
  await t.monitor.runCycle();
  t.state.processes = apps(1);
  let polls = 0;
  t.state.beforePoll = () => { polls += 1; };
  await t.monitor.runCycle();
  await t.monitor.idle();
  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Successful']);
  assert.equal(polls, 1);
  assert.match(t.sent[1].message, /^6 alerts at once:\n- app0: 'app0' is stable/);
  assert.equal(t.sent[1].severity, 'warning');
});

test('usage hovering around the threshold is one alert, cleared below RESOURCE_CLEAR_PERCENT', async () => {
  const t = setup();
  for (const cpu of [81, 81, 79, 81, 73, 79]) {
    t.state.processes = [proc('api', 0, { cpu })];
    await t.monitor.runCycle();
  }
  assert.deepEqual(t.titles(), ['High CPU Usage']);

  t.advance(30 * 60 * 1000);
  await t.monitor.runCycle();
  assert.match(t.sent[1].message, /`79%` \(threshold 80%, clears at 72%\)/);

  t.state.processes = [proc('api', 0, { cpu: 72 })];
  await t.monitor.runCycle();
  assert.equal(t.titles().at(-1), 'CPU Usage Back to Normal');
});

test('a muted app sends nothing, and what is still wrong afterwards is reported', async () => {
  const t = setup({ processes: [proc('api', 0), proc('web', 1), proc('old', 2)] });
  await t.monitor.runCycle();
  const until = t.state.clock + 10 * 60 * 1000;
  t.state.muted = new Map([['api', until], ['old', until]]);

  t.state.processes = [proc('api', 0, { restarts: 1 }), proc('web', 1, { status: 'errored' })];
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0, { restarts: 1, status: 'errored' }), proc('web', 1, { status: 'errored' })];
  await t.monitor.runCycle();
  assert.deepEqual(t.sent.map((alert) => alert.app), ['web']);
  assert.deepEqual(t.monitor.getAlerts().muted.map((m) => m.app), ['api', 'old']);

  t.advance(10 * 60 * 1000);
  await t.monitor.runCycle();
  assert.deepEqual(t.sent.slice(1).map((alert) => `${alert.app}: ${alert.title}`), ['api: Process Status Alert', 'old: App Removed']);
});

test('muting an app during its restart watch defers the outcome', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0, { restarts: 1 })];
  t.state.beforePoll = () => { t.state.muted = new Map([['api', t.state.clock + 60000]]); };
  await t.monitor.runCycle();
  await t.monitor.idle();
  assert.deepEqual(t.titles(), ['Process Restart Detected']);

  t.advance(60000);
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['Process Restart Detected', 'App Recovered']);
});

test('muting all apps also covers PM2 failures', async () => {
  const t = setup({ processes: [proc('api', 0)] });
  t.state.muted = new Map([['*', t.state.clock + 60000]]);
  t.state.fail = new Error('updating');
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), []);
  t.advance(60000);
  await t.monitor.runCycle();
  assert.deepEqual(t.titles(), ['Monitoring Failed']);
});

test('the heartbeat pauses while alerts reach no channel, when enabled', async () => {
  const run = async (env) => {
    const t = setup({ deliver: false, env, processes: [proc('api', 0, { status: 'errored' })] });
    for (let i = 0; i < 4; i += 1) await t.monitor.runCycle();
    return t;
  };
  assert.equal((await run({})).state.pings, 4);
  const t = await run({ HEARTBEAT_PAUSE_AFTER_FAILURES: '2' });
  assert.equal(t.state.pings, 1);
  t.state.deliver = true;
  await t.monitor.runCycle();
  assert.equal(t.state.pings, 2);
});

test('open alerts are listed with their app, even with separators in the name', async () => {
  const t = setup({ processes: [proc('a#1::b', 7, { status: 'errored' })] });
  await t.monitor.runCycle();
  const [alert] = t.monitor.getAlerts().alerts;
  assert.deepEqual([alert.app, alert.pm_id, alert.type, alert.detail, alert.delivered], ['a#1::b', 7, 'status', 'errored', true]);
});

test('outside business hours only danger is sent, and the rest follows as a summary', async () => {
  const env = { BUSINESS_HOURS: '1-5 08:00-20:00', CRON_SCHEDULE: '* * * * *', CRON_TIMEZONE: 'UTC', RESOURCE_ALERT_SAMPLES: '1' };
  const saved = memoryState();
  const night = setup({ env, monitorState: saved, processes: [proc('api', 0), proc('web', 1, { cpu: 95 })] });
  night.state.clock = Date.UTC(2026, 0, 5, 22, 0, 0); // Monday
  await night.monitor.runCycle();
  night.state.processes = [proc('api', 0, { status: 'errored' }), proc('web', 1, { cpu: 1 })];
  await night.monitor.runCycle();
  night.state.processes = [proc('api', 0), proc('web', 1, { cpu: 95 })];
  await night.monitor.runCycle();
  // The recovery of a danger alert is sent too: someone may be up because of it.
  assert.deepEqual(night.titles(), ['Process Status Alert', 'Process Back Online']);

  // The held alerts survive a restart of the monitor and a failed delivery.
  const day = setup({ env, monitorState: saved, deliver: false, processes: [proc('api', 0), proc('web', 1, { cpu: 95 })] });
  day.state.clock = Date.UTC(2026, 0, 6, 7, 59, 0);
  await day.monitor.runCycle();
  assert.deepEqual(day.titles(), []);
  day.advance(60 * 1000);
  await day.monitor.runCycle();
  day.state.deliver = true;
  await day.monitor.runCycle();
  await day.monitor.runCycle();
  const summaries = day.sent.filter((alert) => alert.title === 'Off-Hours Summary');
  assert.equal(summaries.length, 2);
  assert.deepEqual(summaries[1].apps, ['web']);
  assert.match(summaries[1].message, /web: High CPU Usage \(\d+ times\)/);
  assert.match(summaries[1].message, /web: CPU Usage Back to Normal/);
});

test('steady memory growth is reported once and closed when the process restarts', async () => {
  const entries = [];
  const history = { add: (entry) => entries.unshift(entry), list: () => entries, flush: async () => {} };
  const t = setup({ history, env: { MEMORY_GROWTH_PERCENT: '20', MEMORY_GROWTH_WINDOW_MS: '3600000' } });
  for (let minute = 0; minute <= 70; minute += 1) {
    t.state.processes = [
      proc('leak', 0, { memory: 100 + minute + (minute % 3) * 20 }),
      proc('fine', 1, { memory: 100 + (minute % 10) * 10 }),
    ];
    await t.monitor.runCycle();
    t.advance(60 * 1000);
  }
  assert.deepEqual(t.sent.map((alert) => `${alert.app}: ${alert.title}`), ['leak: Memory Keeps Growing']);

  t.state.processes = [proc('leak', 0, { memory: 100, pid: 5 }), proc('fine', 1)];
  await t.monitor.runCycle();
  assert.equal(t.titles().at(-1), 'Memory Growth Stopped');
});

test('each app leaves a shared restart watch with its own result', async () => {
  const t = setup({ processes: [proc('good', 0), proc('slow', 1), proc('bad', 2)] });
  await t.monitor.runCycle();
  t.state.processes = [proc('good', 0, { restarts: 1 }), proc('slow', 1, { restarts: 1, status: 'launching' }), proc('bad', 2, { restarts: 1, status: 'errored' })];
  const watching = [];
  t.state.beforePoll = () => {
    watching.push(t.monitor.getState().watchingRestarts);
    if (watching.length === 3) t.state.processes = t.state.processes.map((p) => (p.name === 'slow' ? { ...p, status: 'online' } : p));
  };
  await t.monitor.runCycle();
  await t.monitor.idle();

  assert.deepEqual(watching.slice(1), [['slow'], ['slow']]);
  assert.deepEqual(t.sent.slice(3).map((alert) => `${alert.app}: ${alert.title}`), ['good: Restart Successful', 'bad: Restart Failed', 'slow: Restart Successful']);
  assert.deepEqual(t.monitor.getState().watchingRestarts, []);
});

test('a watch that cannot read PM2 at its last poll reports the apps as failed', async () => {
  const t = setup({ env: { RECHECK_MAX_ATTEMPTS: '2' }, processes: [proc('api', 0)] });
  await t.monitor.runCycle();
  t.state.processes = [proc('api', 0, { restarts: 1 })];
  t.state.beforePoll = () => { t.state.fail = new Error('PM2 is gone'); };
  await t.monitor.runCycle();
  await t.monitor.idle();
  assert.deepEqual(t.titles(), ['Process Restart Detected', 'Restart Failed']);
  assert.match(t.sent[1].message, /Last error: PM2 is gone/);
  // Nothing was read, so it must not claim that the app left the list.
  assert.match(t.sent[1].message, /could not be read/);
  assert.doesNotMatch(t.sent[1].message, /no longer in the PM2 process list/);
});
