import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { isWithinHours, parseBusinessHours } from '../src/hours.js';
import { buildTrends, detectMemoryGrowth } from '../src/trends.js';

test('hours: parsing and time zones', () => {
  const hours = parseBusinessHours('1-5 08:00-20:00');
  const at = (iso) => isWithinHours(hours, new Date(iso), 'Asia/Seoul');
  assert.equal(at('2026-01-04T22:59:00Z'), false); // Mon 07:59 in Seoul
  assert.equal(at('2026-01-04T23:00:00Z'), true); // Mon 08:00
  assert.equal(at('2026-01-05T11:00:00Z'), false); // Mon 20:00, the end is exclusive
  assert.equal(at('2026-01-10T03:00:00Z'), false); // Sat

  const always = parseBusinessHours('0-7 00:00-24:00');
  assert.equal(isWithinHours(always, new Date('2026-01-04T00:00:00Z'), 'UTC'), true); // Sunday midnight
  assert.deepEqual([...parseBusinessHours('6,7 10:00-12:30').days], [6, 0]);
  for (const bad of ['', '1-5', '5-1 08:00-20:00', '1-5 20:00-08:00', '1-5 08:00-25:00', '8 08:00-20:00', '1-5 08:60-20:00', '1-2-3 08:00-20:00']) {
    assert.equal(parseBusinessHours(bad), null, bad);
  }
});

test('config: BUSINESS_HOURS and MEMORY_GROWTH_PERCENT', () => {
  const load = (env, argv) => loadConfig({ DRY_RUN: 'true', ...env }, argv);
  assert.equal(load({}).config.businessHours, null);
  assert.match(load({ BUSINESS_HOURS: '9 to 5' }).errors.join(), /BUSINESS_HOURS/);
  assert.match(load({ BUSINESS_HOURS: '1-5 08:00-20:00' }).warnings.join(), /around the clock/);
  // A one-off run has no later check that could send the summary.
  assert.equal(load({ BUSINESS_HOURS: '1-5 08:00-20:00' }, ['--once']).config.businessHours, null);
  assert.match(load({ MEMORY_GROWTH_PERCENT: '20', WEB_ENABLED: 'false' }).errors.join(), /WEB_ENABLED/);
});

test('trends: oldest first, gaps kept, long ranges keep their peaks', () => {
  const snapshots = [5, null, 90, 1].map((cpu, i) => ({ timestamp: `t${4 - i}`, processes: [{ name: 'api', pm_id: 0, cpu, memory: 10 }] }));
  assert.deepEqual(buildTrends(snapshots), {
    checks: 4,
    timestamps: ['t1', 't2', 't3', 't4'],
    series: [{ app: 'api', pm_id: 0, cpu: [1, 90, null, 5], memory: [10, 10, 10, 10] }],
  });
  assert.deepEqual(buildTrends(snapshots, 2).series[0].cpu, [90, 5]);
  assert.deepEqual(buildTrends([]), { checks: 0, timestamps: [], series: [] });
});

test('trends: memory growth needs a steady rise over the whole window', () => {
  const now = Date.UTC(2026, 0, 5);
  const windowMs = 60 * 60 * 1000;
  // `memoryAt` and `pidAt` take the minute within the window, 0 to 60.
  const run = (memoryAt, { minutes = 60, pidAt = () => 1 } = {}) => {
    const snapshots = Array.from({ length: minutes }, (_, i) => i + 1).map((ago) => ({
      timestamp: new Date(now - ago * 60 * 1000).toISOString(),
      processes: [{ name: 'api', pm_id: 0, pid: pidAt(60 - ago), memory: memoryAt(60 - ago) }],
    }));
    return detectMemoryGrowth({ name: 'api', pm_id: 0, pid: 1, memory: memoryAt(60) }, snapshots, { percent: 20, windowMs, now }).trend;
  };
  assert.equal(run((m) => 100 + m), 'growing');
  assert.equal(run((m) => 100 + m * 0.1), null); // rising, but by less than 20%
  assert.equal(run((m) => 100 + Math.min(m, 15) * 5), 'steady'); // warmed up, then flat
  assert.equal(run(() => 100), 'steady');
  assert.equal(run((m) => 100 + m, { minutes: 30 }), null); // half of the window is missing
  assert.equal(run((m) => 100 + m, { pidAt: (m) => (m < 30 ? 2 : 1) }), 'steady'); // restarted
});

test('config: warns when the history can never cover the memory growth window', () => {
  const warnings = (env) => {
    const result = loadConfig({ DRY_RUN: 'true', MEMORY_GROWTH_PERCENT: '20', ...env });
    assert.deepEqual(result.errors, []);
    return result.warnings.filter((text) => text.startsWith('MEMORY_GROWTH_PERCENT has no effect'));
  };
  assert.equal(warnings({}).length, 0);
  assert.equal(warnings({ MAX_HISTORY: '400' }).length, 0);
  assert.equal(warnings({ CRON_SCHEDULE: '*/10 * * * * *', MAX_HISTORY: '2160' }).length, 0);
  assert.equal(warnings({ CRON_SCHEDULE: '* * * * * *', MAX_HISTORY: '100000' }).length, 0);

  assert.equal(warnings({ CRON_SCHEDULE: '*/10 * * * * *' }).length, 1); // 1440 checks are 4 hours
  assert.equal(warnings({ CRON_SCHEDULE: '0 */2 * * *' }).length, 1); // one check per two parts
  assert.equal(warnings({ MEMORY_GROWTH_WINDOW_MS: String(20 * 60 * 60 * 1000) }).length, 1); // a night in between
  assert.equal(warnings({ CRON_SCHEDULE: '*/10 * * * * *', MEMORY_GROWTH_PERCENT: '0' }).length, 0);
});

test('config: STATUS_ALLOWED_HOSTS takes plain host names', () => {
  const { config, errors } = loadConfig({ DRY_RUN: 'true', STATUS_ALLOWED_HOSTS: 'Monitor.Example.com, host.docker.internal' });
  assert.deepEqual(errors, []);
  assert.deepEqual(config.web.allowedHosts, ['monitor.example.com', 'host.docker.internal']);
  assert.match(loadConfig({ DRY_RUN: 'true', STATUS_ALLOWED_HOSTS: 'http://a:80' }).errors[0], /STATUS_ALLOWED_HOSTS/);
});
