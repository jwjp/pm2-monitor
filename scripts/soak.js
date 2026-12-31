import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { setup, proc } from '../test/helpers.js';
import { createHistory } from '../src/history.js';
import { createStatusServer } from '../src/server.js';
import { readdir } from 'node:fs/promises';

const seconds = Number(process.argv[2] || 30);
const count = Number(process.argv[3] || 100);
if (!(seconds > 0 && count > 0)) throw new Error('Expected seconds and app count');
const history = createHistory({ maxEntries: 300 });
const t = setup({ history, processes: Array.from({ length: count }, (_, i) => proc('service-' + i, i)) });
const server = createStatusServer({
  host: '127.0.0.1',
  history,
  getState: t.monitor.getState,
  getAlerts: t.monitor.getAlerts,
  rate: 1000000,
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
const start = performance.now();
let cycles = 0,
  baseline,
  last,
  peak = 0,
  longest = 0;
async function sample() {
  global.gc?.();
  const heap = process.memoryUsage().heapUsed;
  const handles = process.getActiveResourcesInfo().length;
  const descriptors = await readdir('/proc/self/fd').then(
    (list) => list.length,
    () => null,
  );
  return { heap, handles, descriptors };
}
try {
  do {
    const at = performance.now();
    t.advance(10000);
    t.state.fail = cycles % 101 === 99 ? new Error('injected PM2 outage') : null;
    t.state.deliver = cycles % 23 !== 0;
    t.state.processes[0].status = cycles % 13 === 1 ? 'errored' : 'online';
    const result = await t.monitor.runCycle();
    assert.equal(result.ok, !t.state.fail);
    const res = await fetch(base + '/readyz');
    assert.equal(res.status, result.ok ? 200 : 503);
    await res.text();
    t.sent.length = 0;
    cycles++;
    longest = Math.max(longest, performance.now() - at);
    if (cycles % 500 === 0) {
      last = await sample();
      baseline ??= last;
      peak = Math.max(peak, last.heap);
    }
    await sleep(5);
  } while (performance.now() - start < seconds * 1000);
  last = await sample();
  console.log(
    JSON.stringify({
      seconds,
      count,
      cycles,
      perSecond: cycles / seconds,
      longest,
      baseline,
      last,
      peak,
      node: process.version,
    }),
  );
  if (baseline) {
    assert.ok(last.handles <= baseline.handles + 8);
    assert.ok(last.heap < baseline.heap + 32 * 1024 * 1024);
    if (last.descriptors) assert.ok(last.descriptors <= baseline.descriptors + 8);
  }
} finally {
  server.close();
  server.closeAllConnections();
  await t.monitor.stop();
}
