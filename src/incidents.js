import { isWithinHours, parseBusinessHours } from './hours.js';
import { redact } from './delivery.js';
import {serviceLevels,insightText} from './service-levels.js';

const day = 86400000;
const average = (items, key) => {
  const values = items.map(item => item[key]).filter(Number.isFinite);
  return values.length ? Math.round(values.reduce((a,b) => a + b, 0) / values.length * 10) / 10 : null;
};

function summarize(rows) {
  return { samples: rows.length, cpu: average(rows,'cpu'), memory: average(rows,'memory'),
    ms: average(rows,'ms'), restarts: rows.reduce((n,r) => n + r.delta, 0) };
}

export function scheduled(o, app, at, zone) {
  return [app, '*'].some(key => {
    const value = o.maintenance?.[key];
    return typeof value === 'string' && isWithinHours(parseBusinessHours(value), new Date(at), zone);
  });
}

export function createIncidents({ config, now, readLog, send, reserve, restart, load, persist, version }) {
  const o = config.platform;
  const levels=serviceLevels(config);
  const seenThisRun=new Set();
  let data = { sequence: 0, records: [], attempts: {}, daily: {}, versions: {}, deployments: [], audit: [], active: {} };
  let samples = new Map();
  const zone = config.timezone;
  const audit = (app, action) => {
    data.audit.unshift({ app, action, at: now() });
    data.audit.length = Math.min(data.audit.length, 200);
  };
  const current = app => data.records.find(r => r.app === app && !r.end);

  async function recover(app, processes, record) {
    if (!restart || !o.repair?.includes(app) || !record || record.owner || record.root || processes.length !== 1) return;
    const p = processes[0];
    if (p.status !== 'online' || record.failures < (o.failures ?? 3) || !Number.isSafeInteger(p.pm_id) || p.pm_id<0 || !p.pid) return;
    const at = now();
    const recent = (Object.hasOwn(data.attempts, app) ? data.attempts[app] : []).filter(t => t > at - 3600000);
    if (recent.length >= (o.maxRestarts ?? 2)) {
      if (!record.blocked) {
        audit(app, 'Circuit open');
        record.blocked = await send({ app, title: 'Automatic Recovery Paused', message: 'Hourly restart budget exhausted.', level: 'danger' });
      }
      return;
    }
    const last = Object.hasOwn(data.attempts, app) ? data.attempts[app].at(-1) : null;
    if (last != null && at - last < (o.cooldownMinutes ?? 10) * 60000) return;
    data.attempts[app] = [...recent, at];
    record.failures = 0;
    record.blocked = false;
    audit(app, 'Restart reserved for #' + p.pm_id);
    try {
      await reserve(data);
      if(record.owner||scheduled(o,app,now(),zone))return;
      await restart(p);
      audit(app, 'Restart requested');
    } catch {
      audit(app, 'Restart refused or failed');
      await send({ app, title: 'Automatic Recovery Failed', message: 'Check the PM2 instance and audit log.', level: 'danger' });
    }
  }

  async function route(record) {
    record.sent ??= [];
    for (const stage of o.escalate ?? []) {
      const key = stage.channel + ':' + stage.minutes;
      if (record.end || record.owner || record.root || record.sent.includes(key) || now() - record.start < stage.minutes * 60000) continue;
      if (await send({ app: record.app, only: stage.channel, title: 'Escalation', message: record.reason + ' · ' + stage.minutes + ' min', level: 'danger' })) record.sent.push(key);
    }
  }

  function deployment(app, rows, tag) {
    if (!tag) return;
    const key = ':' + app;
    if (data.versions[key] && data.versions[key] !== tag) {
      data.deployments.unshift({ app, tag, at: now(), before: summarize(rows), after: [] });
      data.deployments.length = Math.min(50, data.deployments.length);
    }
    data.versions[key] = tag;
  }

  return {
    async init() {
      const saved = await load();
      if (saved?.schema === 1) {
        data = { ...data, ...saved };
        samples = new Map(saved.samples);
        levels.restore(saved.levels);
      }
    },
    async acknowledge(id, owner) {
      const item = data.records.find(r => r.id === id && !r.end);
      if (!item || !/^[\p{L}\p{N}_.@ -]{1,80}$/u.test(owner) || !owner.trim()) return false;
      item.owner = owner;
      audit(item.app, 'Acknowledged by ' + owner);
      await persist(data);
      return true;
    },
    quality:month=>levels.report(now(),month),
    insights:(period,start)=>period==='daily'?'':insightText(levels.report(period==='weekly'?Date.parse(start)+7*day:now(),start.slice(0,7)),period==='monthly'),
    interrupt() { for(const item of data.records)if(!item.end)item.failures=0; },
    view() {
      return { incidents: data.records, deployments: data.deployments, audit: data.audit, host: data.sample?.host };
    },
    previous: () => data.sample ?? {},
    publicStatus() {
      return Object.entries(o.public ?? {}).map(([app, name]) => {
        const days = data.daily[':' + app] ?? {};
        const since = new Date(now() - 89 * day).toISOString().slice(0,10);
        const history = Object.entries(days).filter(([date]) => date >= since).map(([date, [ok, total]]) => ({ date, ok, total }));
        const active = data.active[':' + app];
        return { name, status: scheduled(o, app, now(), zone) ? 'maintenance' : active?.status ?? 'unknown',
          maintenance: o.maintenance?.[app] ?? o.maintenance?.['*'] ?? null, timezone: zone, history,
          incidents: data.records.filter(r => r.app === app).slice(0,20).map(({ start, end }) => ({ start, end })) };
      });
    },
    async observe(processes, checks, sample, skip, skipAction = skip) {
      data.schema = 1;
      data.sample = sample;
      const at = now();
      const date = new Date(at).toISOString().slice(0,10);
      const names = new Set([...processes.map(p => p.name), ...config.requiredApps, ...Object.keys(o.public ?? {}), ...Object.values(o.dependencies ?? {}),...Object.keys(o.slo??{}),
        ...data.records.filter(r => !r.end).map(r => r.app), ...samples.keys()]);
      const failed = new Set();
      for (const app of names) {
        if (!processes.some(p => p.name === app) || processes.some(p => p.name === app && p.status !== 'online' && !config.ignoreStatuses.includes(p.status)) ||
          checks.some(c => c.type === 'http' && c.app === app && c.ok === false)) failed.add(app);
      }
      for (const app of names) {
        const key = ':' + app;
        const group = processes.filter(p => p.name === app);
        const http = checks.find(c => c.type === 'http' && c.app === app);
        const rows = samples.get(app) ?? [];
        const prev = rows.at(-1);
        const restarts = group.reduce((sum,p) => sum + p.restarts, 0);
        const counts = Object.fromEntries(group.map(p => [p.pm_id, p.restarts]));
        const delta = group.reduce((total,p) => total + Math.max(0, p.restarts - (prev?.counts?.[p.pm_id] ?? p.restarts)), 0);
        const row = { at, cpu: average(group,'cpu'), memory: average(group,'memory'), ms: http?.ms ?? null,
          restarts, counts, delta };
        deployment(app, rows, version(app));
        const release = data.deployments.find(r => r.app === app);
        if (release && release.after.length < 10) {
          release.after.push(row);
          release.summary = summarize(release.after);
          if (release.after.length === 10 && !skip(app)) {
            const worse = ['cpu','memory','ms'].filter(k => release.before[k] > 0 && release.summary[k] > release.before[k] * 1.5);
            if (worse.length) await send({ app, title: 'Deployment Regression', message: worse.join(', ') + ' rose by more than 50%.', level: 'warning' });
          }
        }
        if (Object.hasOwn(o.public ?? {}, app)) {
          const bucket = data.daily[key] ??= {};
          const pair = bucket[date] ??= [0,0];
          const maintenance = scheduled(o, app, at, zone);
          if (!maintenance) {
            pair[1]++;
            if (!failed.has(app)) pair[0]++;
          }
          for (const d of Object.keys(bucket).sort().slice(0,-90)) delete bucket[d];
          data.active[key] = { status: maintenance ? 'maintenance' : failed.has(app) ? 'down' : 'online' };
        }
        row.status=group.map(p=>p.status).join(',')||'missing';
        row.http=http?.detail??null;
        if(!skip(app)&&http?.ok!==null)levels.observe(app,row,!failed.has(app),!group.length||group.some(p=>p.status==='errored'));
        if (group.length) samples.set(app, [...rows, row].slice(-10));
        else samples.delete(app);
        if (skip(app)) {
          const active = current(app);
          if (active) active.failures = 0;
          continue;
        }
        let incident = current(app);
        if (failed.has(app) || row.delta) {
          const parent = o.dependencies?.[app];
          if (!incident) {
            const reason = !group.length ? 'Missing' : http?.ok === false ? http.detail : row.delta ? 'Restart' : 'Not online';
            incident = { app, id: at + '-' + data.sequence++, start: at, reason, before: rows, after: [], failures: 0, hints: [] };
            if (row.cpu >= config.thresholds.cpu) incident.hints.push('High CPU');
            if (row.memory >= config.thresholds.memoryMb) incident.hints.push('High memory');
            if (prev && row.memory > prev.memory * 1.5) incident.hints.push('Memory spike');
            if (config.restartLogLines && readLog && group[0]?.errLogPath) {
              try {
                incident.log = redact((await readLog(group[0].errLogPath, config.restartLogLines)).join('\n')).slice(-1200);
                if (/heap out of memory|ENOMEM/i.test(incident.log)) incident.hints.push('Possible memory exhaustion');
              } catch { /* log excerpts are optional */ }
            }
            data.records.unshift(incident);
          }
          incident.root = failed.has(parent) ? parent : null;
          const identity=group.length===1?group[0].pm_id+'/'+group[0].pid:null;
          const continuous=incident.identity===identity&&seenThisRun.has(incident.id);
          incident.failures = http?.ok === false && identity&&!incident.root&&!skipAction(app) ? (continuous?incident.failures:0) + 1 : 0;
          incident.identity=identity;
          seenThisRun.add(incident.id);
          if (!skipAction(app)) {
            await route(incident);
            await recover(app, group, incident);
          }
        } else if (incident && http?.ok !== null) {
          seenThisRun.delete(incident.id);
          incident.end = at;
          incident.durationMs = at - incident.start;
        }
        if (incident) incident.after = [...incident.after, row].slice(-10);
      }
      for (const item of data.records.filter(r => r.end && r.sent?.length)) {
        for (const channel of new Set(item.sent.map(s => s.split(':')[0]))) {
          if (await send({ app: item.app, only: channel, title: 'Escalation Resolved', message: 'Recovered after ' + Math.round(item.durationMs / 1000) + 's.', level: 'good' })) {
            item.sent = item.sent.filter(s => !s.startsWith(channel + ':'));
          }
        }
      }
      data.records = data.records.filter((r,i) => !r.end || r.sent?.length || i < 100);
      data.levels=levels.save();
      data.samples = [...samples];
      await persist(data);
    },
  };
}
