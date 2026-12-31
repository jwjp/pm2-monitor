// A per-instance median resists isolated spikes. Floors prevent tiny changes
// around idle CPU or flat memory from becoming statistically large alerts.
export function anomalyLimits(history, sigma) {
  const samples = new Map();
  for (const { processes } of history.list(20)) {
    for (const p of processes) {
      if (p?.status !== 'online') continue;
      const key = p.name + '#' + p.pm_id;
      if (!samples.has(key)) samples.set(key, { cpu: [], memory: [] });
      for (const field of ['cpu', 'memory']) {
        if (Number.isFinite(p[field])) samples.get(key)[field].push(p[field]);
      }
    }
  }
  const median = (values) => {
    const sorted = values.toSorted((a, b) => a - b);
    return (sorted[9] + sorted[10]) / 2;
  };
  return (key, field) => {
    const values = samples.get(key)?.[field];
    if (values?.length !== 20) return null;
    const base = median(values);
    const deviation = median(values.map((v) => Math.abs(v - base)));
    return base + Math.max(field === 'cpu' ? 10 : 32, sigma * 1.4826 * deviation);
  };
}

export async function inspectTargets(config, processes, { checkHttp, readDisk, skip }) {
  const present = new Set(processes.map((p) => p.name));
  const online = new Set(processes.filter((p) => p.status === 'online').map((p) => p.name));
  const results = [];
  for (const app of config.requiredApps) {
    results.push({ app, type: 'required', ok: present.has(app), detail: present.has(app) ? 'Present' : 'Missing from PM2' });
  }
  const http = [...config.httpChecks].map(async ([app, url]) => {
    if (!online.has(app) || skip(app)) return { app, type: 'http', ok: null, detail: 'Skipped' };
    return { app, type: 'http', ...await checkHttp(url, config.httpTimeoutMs) };
  });
  const disks = config.diskPaths.map(async (path) => {
    const free = await readDisk(path);
    const ok = free !== null && free >= config.diskFreePercent;
    const detail = path + (free === null ? ' unavailable' : ' ' + free + '% free (minimum ' + config.diskFreePercent + '%)');
    return { app: 'pm2-monitor', type: 'disk', path, ok, detail, free };
  });
  return results.concat(await Promise.all([...http, ...disks]));
}

export const titles = {
  infra: ['Infrastructure Alert', 'Infrastructure Recovered'],
  required: ['Required App Missing', 'Required App Present'],
  http: ['HTTP Check Failed', 'HTTP Check Recovered'],
  disk: ['Disk Space Alert', 'Disk Space Recovered'],
};
