import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import axios from 'axios';

const kinds = ['mysql', 'mariadb', 'postgres', 'redis', 'dns', 'api', 'websocket', 'queue', 'cron'];
const positive = (v) => Number.isFinite(v) && v > 0;
const text = (v) => typeof v === 'string' && v.length > 0 && v.length <= 2048 && !/[\r\n]/.test(v);
const map = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v, allowed) => map(v) && Object.keys(v).every((k) => allowed.includes(k));
const validName = (s) => text(s) && /^[\w.-]{1,64}$/.test(s);
const validKey = (k) => text(k) && /^[!-~]{24,256}$/.test(k);
const url = (s, protocols) => {
  if (!text(s) || !URL.canParse(s)) return false;
  const u = new URL(s);
  return protocols.includes(u.protocol) && !!u.hostname && !u.username && !u.password;
};

export function validateExtensions(o, check) {
  for (const key of ['slo', 'allocationMB']) {
    if (!(key in o)) continue;
    check(
      map(o[key]) &&
        Object.entries(o[key]).every(([app, n]) => text(app) && positive(n) && n <= (key === 'slo' ? 100 : 1e9)),
      key,
    );
  }
  if ('agent' in o) {
    const a = o.agent;
    check(
      keys(a, ['url', 'name', 'key']) && validName(a.name) && validKey(a.key) && url(a.url, ['https:', 'http:']),
      'agent',
    );
    const target = new URL(a.url);
    check(
      target.origin + '/' === target.href &&
        (target.protocol === 'https:' || ['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname)),
      'agent.origin',
    );
  }
  if ('agents' in o) {
    check(map(o.agents) && Object.keys(o.agents).length <= 128, 'agents');
    const secrets = new Set();
    for (const [name, p] of Object.entries(o.agents)) {
      check(
        validName(name) &&
          keys(p, ['key', 'group', 'tags', 'timeoutSeconds']) &&
          validKey(p.key) &&
          !secrets.has(p.key),
        'agents.key',
      );
      secrets.add(p.key);
      check(!('group' in p) || text(p.group), 'agents.group');
      check(!('tags' in p) || (Array.isArray(p.tags) && p.tags.length <= 20 && p.tags.every(text)), 'agents.tags');
      check(
        !('timeoutSeconds' in p) ||
          (Number.isInteger(p.timeoutSeconds) && p.timeoutSeconds >= 5 && p.timeoutSeconds <= 604800),
        'agents.timeoutSeconds',
      );
    }
  }
  if (!('checks' in o)) return;
  check(map(o.checks) && Object.keys(o.checks).length <= 32, 'checks');
  for (const [name, c] of Object.entries(o.checks)) {
    check(validName(name) && map(c) && kinds.includes(c.type), 'checks.type');
    const fields = {
      mysql: [],
      mariadb: [],
      postgres: [],
      redis: ['maxMB'],
      dns: ['host', 'expected'],
      api: ['field', 'equals', 'status'],
      websocket: ['send', 'expect'],
      queue: ['depth', 'maxDepth', 'lag', 'maxLag'],
      cron: ['file', 'maxAge'],
    };
    check(
      keys(c, [
        'type',
        'timeout',
        'maxMs',
        ...fields[c.type],
        ...(['dns', 'cron'].includes(c.type) ? [] : ['url']),
      ]),
      'checks.options',
    );
    for (const k of ['maxMs', 'timeout', 'maxAge', 'maxMB', 'maxDepth', 'maxLag'])
      if (k in c)
        check(positive(c[k]) && (k !== 'timeout' || (Number.isInteger(c[k]) && c[k] <= 30000)), 'checks.limit');
    if (c.type === 'cron') check(text(c.file) && positive(c.maxAge), 'checks.cron');
    else if (c.type === 'dns') check(text(c.host) && (!('expected' in c) || text(c.expected)), 'checks.dns');
    else if (c.type === 'websocket')
      check(url(c.url, ['wss:', 'ws:']) && text(c.send) && text(c.expect), 'checks.websocket');
    else if (['mysql', 'postgres', 'mariadb', 'redis'].includes(c.type)) {
      const schemes = {
        postgres: ['postgres:', 'postgresql:'],
        mysql: ['mysql:'],
        mariadb: ['mysql:'],
        redis: ['redis:', 'rediss:'],
      };
      check(
        text(c.url) && URL.canParse(c.url) && schemes[c.type].includes(new URL(c.url).protocol),
        'checks.database',
      );
    } else check(url(c.url, ['http:', 'https:']), 'checks.url');
    if (c.type === 'queue')
      check(text(c.depth) && positive(c.maxDepth) && (!('maxLag' in c) || text(c.lag)), 'checks.queue');
    if (c.type === 'api') {
      check(
        !('status' in c) || (Number.isInteger(c.status) && c.status >= 100 && c.status <= 599),
        'checks.status',
      );
      check(
        'equals' in c === 'field' in c &&
          (!('field' in c) || (text(c.field) && !['object', 'function'].includes(typeof c.equals))),
        'checks.field',
      );
    }
  }
}

function field(data, key) {
  return key.split('.').reduce((v, k) => (v != null && Object.hasOwn(v, k) ? v[k] : undefined), data);
}

async function database(c, timeout, driver, signal) {
  if (c.type === 'redis') {
    const client = driver('redis').createClient({
      url: c.url,
      socket: { connectTimeout: timeout, reconnectStrategy: false },
    });
    client.on('error', () => {});
    const close = () => {
      if (client.isOpen) client.destroy();
    };
    signal.addEventListener('abort', close, { once: true });
    try {
      await client.connect();
      const pong = await client.ping();
      const bytes = Number(/used_memory:(\d+)/.exec(await client.info('memory'))?.[1]);
      return [
        pong === 'PONG' && Number.isFinite(bytes) && (!c.maxMB || bytes <= c.maxMB * 1048576),
        Math.round(bytes / 1048576) + ' MB',
      ];
    } finally {
      close();
    }
  }
  const pg = c.type === 'postgres';
  const client = pg
    ? new (driver('pg').Client)({
        connectionString: c.url,
        connectionTimeoutMillis: timeout,
        query_timeout: timeout,
      })
    : driver('mysql2').createConnection({ uri: c.url, connectTimeout: timeout });
  client.on('error', () => {});
  const close = () => (pg ? client.end().catch(() => {}) : client.destroy());
  signal.addEventListener('abort', close, { once: true });
  try {
    if (pg) {
      await client.connect();
      await client.query('SELECT 1');
    } else await client.promise().query({ sql: 'SELECT 1', timeout });
    return [true, 'query OK'];
  } finally {
    await close();
  }
}

function ws(c, signal) {
  return new Promise((resolve) => {
    const socket = new WebSocket(c.url);
    const done = (ok) => {
      resolve([ok, ok ? 'reply matched' : 'no matching reply']);
      socket.close();
    };
    socket.onopen = () => socket.send(c.send);
    socket.onmessage = (e) => done(e.data === c.expect);
    socket.onerror = () => done(false);
    socket.onclose = () => resolve([false, 'closed']);
    signal.addEventListener('abort', () => done(false), { once: true });
  });
}

async function run(c, dir, previous, signal, timeout) {
  if (c.type === 'cron') {
    const age = Math.round((Date.now() - (await fs.stat(path.resolve(dir, c.file))).mtimeMs) / 1000);
    return [age >= 0 && age <= c.maxAge, age + 's since heartbeat'];
  }
  if (c.type === 'dns') {
    const addresses = (await dns.resolve4(c.host)).sort().join(',');
    return [
      (!c.expected || addresses.split(',').includes(c.expected)) && (!previous || previous === addresses),
      addresses,
      addresses,
    ];
  }
  if (c.type === 'websocket') return ws(c, signal);
  if (!['api', 'queue'].includes(c.type))
    return database(c, timeout, createRequire(path.resolve(dir, 'package.json')), signal);
  const { status, data } = await axios.get(c.url, {
    signal,
    proxy: false,
    timeout,
    maxRedirects: 0,
    maxContentLength: 262144,
    validateStatus: () => true,
  });
  if (c.type === 'queue') {
    const depth = field(data, c.depth),
      lag = c.maxLag ? field(data, c.lag) : 0;
    const valid = [depth, lag].every((n) => Number.isFinite(n) && n >= 0);
    return [
      status === 200 && valid && depth <= c.maxDepth && lag <= (c.maxLag ?? Infinity),
      valid ? 'depth ' + depth + ', lag ' + lag : 'invalid queue response',
    ];
  }
  return [status === (c.status ?? 200) && (!c.field || field(data, c.field) === c.equals), 'HTTP ' + status];
}

export async function checkDependencies(checks, dir, prior = {}) {
  const dnsRecords = { ...prior };
  const results = await Promise.all(
    Object.entries(checks ?? {}).map(async ([name, c]) => {
      const start = performance.now(),
        timeout = c.timeout ?? 4000;
      const controller = new AbortController();
      let timer;
      let result;
      try {
        result = await Promise.race([
          run(c, dir, prior[name], controller.signal, timeout),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new Error('timeout'));
            }, timeout);
          }),
        ]);
      } catch (error) {
        result = [false, error.code === 'MODULE_NOT_FOUND' ? 'driver missing' : 'failed or timed out'];
      } finally {
        clearTimeout(timer);
      }
      const [ok, detail, addresses] = result;
      if (addresses) dnsRecords[name] = addresses;
      const ms = Math.round(performance.now() - start);
      return {
        app: 'pm2-monitor',
        type: 'infra',
        path: 'dependency/' + name,
        ok: ok && ms <= (c.maxMs ?? Infinity),
        ms,
        detail: name + ' · ' + detail + ' · ' + ms + 'ms',
      };
    }),
  );
  return { results, dnsRecords };
}
