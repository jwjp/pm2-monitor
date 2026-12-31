const DAY = 86400000;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const sum = (rows, key) => rows.reduce((n, r) => n + (r[key] ?? 0), 0);
const mean = (n, count) => (count ? Math.round((n / count) * 100) / 100 : null);
const pct = (n, total) => (total ? Math.round((n / total) * 1000000) / 10000 : null);
const week = (t) => iso(t - ((new Date(t).getUTCDay() + 6) % 7) * DAY);

function aggregate(rows) {
  const checks = sum(rows, 'checks'),
    good = sum(rows, 'good');
  const peaks = Array(168).fill(0);
  for (const r of rows) for (const [key, value] of Object.entries(r.hours ?? {})) peaks[+key] += value;
  const top = peaks.indexOf(Math.max(...peaks));
  return {
    checks,
    good,
    uptime: pct(good, checks),
    outages: sum(rows, 'starts'),
    critical: sum(rows, 'critical'),
    mttrMs: mean(sum(rows, 'duration'), sum(rows, 'recoveries')),
    mtbfMs: mean(sum(rows, 'between'), sum(rows, 'intervals')),
    cpu: mean(sum(rows, 'cpu'), sum(rows, 'cpus')),
    memory: mean(sum(rows, 'memory'), sum(rows, 'mems')),
    peakMemory: Math.max(0, ...rows.map((r) => r.peak)),
    busiestHourUTC: peaks[top] ? { weekday: Math.floor(top / 24), hour: top % 24, count: peaks[top] } : null,
  };
}

// Coverage is check-based. Never extrapolate unobserved nights or PM2 outages.
export function serviceLevels(config) {
  const options = config.platform;
  let services = new Map();
  function observe(app, row, healthy, critical = false) {
    const state = services.get(app) ?? { days: {} };
    services.set(app, state);
    const date = iso(row.at);
    const d = (state.days[date] ??= {
      checks: 0,
      good: 0,
      starts: 0,
      critical: 0,
      recoveries: 0,
      duration: 0,
      intervals: 0,
      between: 0,
      cpu: 0,
      cpus: 0,
      memory: 0,
      mems: 0,
      peak: 0,
      hours: {},
    });
    d.checks++;
    if (healthy) {
      d.good++;
      if (state.down != null) {
        d.recoveries++;
        d.duration += Math.max(0, row.at - state.down);
        state.down = null;
      }
    } else if (state.down == null) {
      if (state.lastFailure != null) {
        d.intervals++;
        d.between += Math.max(0, row.at - state.lastFailure);
      }
      state.down = state.lastFailure = row.at;
      d.starts++;
      if (critical) d.critical++;
      const dt = new Date(row.at);
      const slot = dt.getUTCDay() * 24 + dt.getUTCHours();
      d.hours[slot] = (d.hours[slot] ?? 0) + 1;
    }
    if (Number.isFinite(row.cpu)) {
      d.cpu += row.cpu;
      d.cpus++;
    }
    if (Number.isFinite(row.memory)) {
      d.memory += row.memory;
      d.mems++;
      d.peak = Math.max(d.peak, row.memory);
    }
    if (Object.keys(state.days).length > 100) delete state.days[Object.keys(state.days).sort()[0]];
  }

  function report(at, month = iso(at).slice(0, 7)) {
    const list = [];
    for (const [app, state] of services) {
      const entries = Object.entries(state.days);
      const range = (start, end) =>
        aggregate(entries.filter(([date]) => date >= start && date < end).map(([, d]) => d));
      const monthly = aggregate(entries.filter(([d]) => d.startsWith(month)).map(([, r]) => r));
      const target = options.slo?.[app];
      const allowed = Number.isFinite(target) ? (monthly.checks * (100 - target)) / 100 : null;
      const consumed = monthly.checks - monthly.good;
      const budget =
        allowed === null
          ? null
          : { allowed: +allowed.toFixed(4), consumed, remaining: +(allowed - consumed).toFixed(4) };
      const recent = range(iso(at - 29 * DAY), iso(at + DAY));
      const weeks = Array.from({ length: 4 }, (_, i) =>
        range(week(at - (i + 1) * 7 * DAY), week(at - i * 7 * DAY)),
      );
      const [current, previous] = weeks;
      const allocation = options.allocationMB?.[app];
      const candidate =
        Number.isFinite(allocation) &&
        recent.memory !== null &&
        recent.cpu !== null &&
        recent.cpu < 10 &&
        recent.peakMemory > 0 &&
        recent.peakMemory * 1.5 < allocation &&
        recent.checks >= 30;
      const trend = weeks
        .slice(0, 3)
        .every((w, i) => w.memory !== null && weeks[i + 1].memory !== null && w.memory > weeks[i + 1].memory);
      list.push({
        app,
        month,
        target: Number.isFinite(target) ? target : null,
        monthly,
        budget,
        atRisk: budget !== null && monthly.checks >= 3 && consumed > 0 && consumed >= allowed * 0.8,
        weekly: {
          current,
          previous,
          outageChange: current.outages - previous.outages,
          mttrChangeMs:
            current.mttrMs !== null && previous.mttrMs !== null ? current.mttrMs - previous.mttrMs : null,
          memoryGrowing: trend,
        },
        recent,
        reviewMB: candidate ? Math.floor(allocation - 1.5 * recent.peakMemory) : null,
      });
    }
    return list;
  }
  return {
    observe,
    report,
    save: () => [...services],
    restore(rows) {
      if (Array.isArray(rows))
        services = new Map(
          rows.filter(
            (r) => Array.isArray(r) && typeof r[0] === 'string' && r[1]?.days && typeof r[1].days === 'object',
          ),
        );
    },
  };
}

export function insightText(items, monthly) {
  return items
    .slice(0, 30)
    .map((s) => {
      const w = s.weekly;
      const row = monthly ? s.monthly : w.current;
      const common =
        s.app +
        ' ' +
        (row.uptime ?? 'n/a') +
        '% · ' +
        row.outages +
        ' outages · MTTR ' +
        (row.mttrMs === null ? 'n/a' : Math.round(row.mttrMs / 1000) + 's');
      return monthly
        ? common + ' · target ' + (s.target ?? '—') + '% · budget ' + (s.budget?.remaining ?? '—') + ' checks'
        : common +
            ' · Δ ' +
            w.outageChange +
            (w.memoryGrowing ? ' · memory rising' : '') +
            (s.reviewMB ? ' · review ' + s.reviewMB + ' MB' : '');
    })
    .join('\n')
    .slice(0, 2400);
}
