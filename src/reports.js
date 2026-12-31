const dayMs = 86400000;

function periodStart(date, period) {
  if(period==='monthly')return date.slice(0,7)+'-01';
  if (period === 'daily') return date;
  const mondayOffset = (new Date(date).getUTCDay() + 6) % 7;
  return new Date(Date.parse(date) - mondayOffset * dayMs).toISOString().slice(0, 10);
}

function empty(start) {
  return { start, checks: 0, healthy: 0, outages: 0, failures: 0, cpu: 0, cpuCount: 0, memory: 0, memoryCount: 0 };
}

function valid(bucket) {
  return bucket?.checks > 0 && typeof bucket.start === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(bucket.start) &&
    Object.keys(empty('')).slice(1).every((key) => Number.isFinite(bucket[key]) && bucket[key] >= 0);
}

function describe(b) {
  const avg = (key, unit) => b[key + 'Count'] ? (b[key] / b[key + 'Count']).toFixed(1) + unit : 'n/a';
  return b.start + ' · ' + b.checks + ' checks, ' + (100 * b.healthy / b.checks).toFixed(2) +
    '% healthy, ' + b.outages + ' outage starts, ' + b.failures + ' PM2 read failures. Mean per online instance: CPU ' +
    avg('cpu', '%') + ', memory ' + avg('memory', ' MB') + '.';
}

// Calendar buckets survive a restart and do not depend on dashboard retention.
export function createReports(periods, timezone) {
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone });
  const buckets = new Map(periods.map((period) => [period, { pending: [] }]));
  return {
    save: () => Object.fromEntries(buckets),
    restore(saved) {
      for (const [period, state] of buckets) {
        const raw = saved?.[period];
        if (valid(raw?.current)) state.current = raw.current;
        if (Array.isArray(raw?.pending)) state.pending = raw.pending.filter(valid).slice(-14);
        state.down = raw?.down === true;
      }
    },
    record(at, processes, healthy) {
      if (!buckets.size) return;
      const today = date.format(at);
      for (const [period, state] of buckets) {
        const start = periodStart(today, period);
        if (state.current?.start !== start) {
          if (state.current) state.pending = [...state.pending, state.current].slice(-14);
          state.current = empty(start);
        }
        const b = state.current;
        b.checks++;
        if (healthy) b.healthy++;
        else if (!state.down) b.outages++;
        state.down = !healthy;
        if (!processes) b.failures++;
        for (const p of processes ?? []) {
          if (p.status !== 'online') continue;
          for (const field of ['cpu', 'memory']) {
            if (!Number.isFinite(p[field])) continue;
            b[field] += p[field];
            b[field + 'Count']++;
          }
        }
      }
    },
    async flush(notify, insights) {
      for (const [period, state] of buckets) {
        const pending = state.pending.slice(0, insights ? 1 : 8);
        if (!pending.length) continue;
        const sent = await notify({
          app: 'pm2-monitor', apps: null, level: 'good', severity: 'warning',
          title: period === 'daily' ? 'Daily Operations Report' : period==='monthly'?'Monthly SLA Report':'Weekly Operations Report',
          message: [pending.map(describe).join('\n'),insights?.(period,pending[0].start)].filter(Boolean).join('\n'),
        });
        if (sent) state.pending.splice(0, pending.length);
      }
    },
  };
}
