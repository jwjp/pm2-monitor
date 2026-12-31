import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import si from 'systeminformation';

export function probe(address, secure, timeout = 4000) {
  const [host, port] = address.split(':');
  return new Promise(resolve => {
    const socket = secure ? tls.connect({ host, port: +port, servername: net.isIP(host) ? undefined : host }) :
      net.connect({ host, port: +port });
    const timer = setTimeout(() => finish(null), timeout);
    function finish(value) {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    }
    socket.once('error', () => finish(null));
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      const expiry = secure ? Date.parse(socket.getPeerCertificate().valid_to) : null;
      finish(secure ? Math.floor((expiry - Date.now()) / 86400000) : true);
    });
  });
}

export function createHostReader() {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  let previous = os.cpus();
  return async () => {
    const current = os.cpus();
    let total = 0;
    let idle = 0;
    current.forEach(({ times }, i) => {
      if (!previous[i]) return;
      for (const key in times) total += times[key] - previous[i].times[key];
      idle += times.idle - previous[i].times.idle;
    });
    previous = current;
    const [memory, networks, daemon] = await Promise.all([
      si.mem().catch(() => null), si.networkStats('*').catch(() => []),
      fs.readFile(path.join(process.env.PM2_HOME || path.join(os.homedir(), '.pm2'), 'pm2.pid'), 'utf8').catch(() => ''),
    ]);
    const lag = Math.max(0, Math.round(delay.max / 1e6) - 20);
    delay.reset();
    const bytes = field => networks.reduce((sum, i) => sum + (i[field] || 0), 0);
    return {
      cpu: total ? Math.round(100 * (1 - idle / total)) : null,
      memory: memory ? Math.round(100 * (1 - memory.available / memory.total)) : null,
      swap: memory?.swaptotal ? Math.round(100 * memory.swapused / memory.swaptotal) : 0,
      load: os.loadavg()[0], rx: bytes('rx_bytes'), tx: bytes('tx_bytes'),
      rss: Math.round(process.memoryUsage().rss / 1048576), lag,
      boot: Date.now() - os.uptime() * 1000, daemon: Number(daemon) || null,
    };
  };
}

export async function restartInstance(bin, id) {
  if (!Number.isSafeInteger(id) || id < 0) throw new Error('Invalid PM2 id');
  const run = promisify(execFile);
  const options = { timeout: 15000, windowsHide: true };
  if (process.platform !== 'win32') return run(bin, ['restart', String(id)], options);
  if (/["%&|<>^!\r\n]/.test(bin)) throw new Error('Unsupported PM2 path');
  return run(process.env.ComSpec || 'cmd.exe', ['/d','/s','/c','""' + bin + '" restart ' + id + '"'],
    { ...options, windowsVerbatimArguments: true });
}

export async function infrastructure(o, host, previous, checks, at, getSize = async file => (await fs.stat(file)).size) {
  const results = [];
  const add = (name, ok, detail) => results.push({ app: 'pm2-monitor', type: 'infra', path: name, ok, detail: name + ': ' + detail });
  for (const k of ['cpu','memory','swap','load','lag','rss']) {
    if (o[k] && host?.[k] != null) add(k, host[k] <= o[k], host[k] + ' / ' + o[k]);
  }
  if (host && previous.host) {
    add('System boot', Math.abs(host.boot - previous.host.boot) < 60000, 'boot time change');
    if (host.daemon && previous.host.daemon) add('PM2 daemon', host.daemon === previous.host.daemon, 'PID change');
  }
  await Promise.all(['tcp','tls'].flatMap(kind => Object.entries(o[kind] ?? {}).map(async ([name, address]) => {
    const value = await probe(address, kind === 'tls').catch(() => null);
    const ok = kind === 'tls' ? value !== null && value > (o.certDays ?? 21) : value === true;
    add(kind + '/' + name, ok, value === null ? 'unreachable or invalid' : kind === 'tls' ? value + ' days left' : 'connected');
  })));
  const files = {};
  for (const [name, file] of Object.entries(o.logs ?? {})) {
    const size = await getSize(file).catch(() => null);
    const growth = Math.max(0, (size - (previous.files?.[name] ?? size)) / 1048576);
    files[name] = size;
    add('log/' + name, size !== null && growth < (o.logMB ?? 50), size === null ? 'unreadable' : '+' + growth.toFixed(2) + ' MB');
  }
  const disks = {};
  for (const { path: file, free } of checks.filter(c => c.type === 'disk' && Number.isFinite(c.free))) {
    const old = previous.disks?.[file] ?? [];
    const series = [...old, [at, free]].slice(-60);
    disks[file] = series;
    if (!o.diskHours || series.length < 3) continue;
    const [start, initial] = series[0];
    const hours = initial > free ? (at - start) / 3600000 * free / (initial - free) : Infinity;
    add('forecast/' + file, hours > o.diskHours, Number.isFinite(hours) ? hours.toFixed(1) + ' hours to full' : 'stable');
  }
  return { results, sample: { host, files, disks } };
}
