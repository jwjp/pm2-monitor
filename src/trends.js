const MAX_POINTS = 120;
const GROWTH_BUCKETS = 6;

/**
 * Turns history snapshots (newest first) into one CPU and memory series per
 * instance, oldest first. Long ranges are reduced to `maxPoints` points that
 * keep the highest value of each interval, so short peaks stay visible. A point
 * is null when no value was read.
 */
export function buildTrends(snapshots, maxPoints = MAX_POINTS) {
  const ordered = [...snapshots].reverse();
  const size = Math.max(1, Math.ceil(ordered.length / maxPoints));
  const points = Math.ceil(ordered.length / size);
  const timestamps = [];
  const series = new Map();

  ordered.forEach(({ timestamp, processes }, index) => {
    const point = Math.floor(index / size);
    timestamps[point] ??= timestamp;
    for (const p of processes ?? []) {
      const key = `${p.name}#${p.pm_id}`;
      let entry = series.get(key);
      if (!entry) {
        entry = { app: p.name, pm_id: p.pm_id, cpu: Array(points).fill(null), memory: Array(points).fill(null) };
        series.set(key, entry);
      }
      for (const field of ['cpu', 'memory']) {
        if (typeof p[field] === 'number') entry[field][point] = Math.max(entry[field][point] ?? 0, p[field]);
      }
    }
  });
  return { checks: ordered.length, timestamps, series: [...series.values()] };
}

/**
 * Looks for a leak: the lowest memory use of each sixth of the window keeps
 * rising. The lowest value is what stays after garbage collection, and asking
 * every step for a fair share of the growth rules out an app that warmed up and
 * then levelled off.
 *
 * `trend` is 'growing', 'steady' (stopped growing, or a new process), or null
 * when the window is not covered by readings or the picture is unclear.
 */
export function detectMemoryGrowth(proc, snapshots, { percent, windowMs, now }) {
  const lows = Array(GROWTH_BUCKETS).fill(null);
  const start = now - windowMs;
  const add = (at, memory) => {
    const bucket = Math.min(GROWTH_BUCKETS - 1, Math.floor(((at - start) / windowMs) * GROWTH_BUCKETS));
    lows[bucket] = Math.min(lows[bucket] ?? Infinity, memory);
  };

  if (typeof proc.memory === 'number') add(now, proc.memory);
  for (const { timestamp, processes } of snapshots) {
    const at = Date.parse(timestamp);
    if (!(at >= start)) break; // Newest first, so the rest is older.
    const past = processes.find((p) => p.pm_id === proc.pm_id && p.name === proc.name);
    if (!past) continue;
    if (past.pid !== proc.pid) return { trend: 'steady' };
    if (typeof past.memory === 'number') add(at, past.memory);
  }
  if (lows.includes(null)) return { trend: null };

  const from = lows[0];
  const to = lows.at(-1);
  const growth = to - from;
  const steps = lows.slice(1).map((low, i) => low - lows[i]);
  const fairShare = growth / steps.length / 4;
  if (from > 0 && growth > 0 && (growth / from) * 100 >= percent && steps.every((step) => step >= fairShare)) {
    return { trend: 'growing', from, to };
  }
  return { trend: steps.at(-1) <= 0 ? 'steady' : null };
}

/**
 * Whether `detectMemoryGrowth` can ever have a reading in every part of its
 * window. `runs` are upcoming check times in ms, oldest first. At each check
 * the history holds the `maxHistory` checks before it.
 */
export function canDetectGrowth(runs, { maxHistory, windowMs }) {
  const step = windowMs / GROWTH_BUCKETS;
  // First run in or after each bucket. The last bucket always holds the check itself.
  const first = Array(GROWTH_BUCKETS - 1).fill(0);
  return runs.some((now, i) => {
    const start = now - windowMs;
    if (runs[0] > start + step) return false;
    return first.every((_, bucket) => {
      while (runs[first[bucket]] < start + bucket * step) first[bucket] += 1;
      return runs[Math.max(first[bucket], i - maxHistory)] < start + (bucket + 1) * step;
    });
  });
}
