import { parseBusinessHours } from './hours.js';
import { validateExtensions } from './extensions.js';

const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
const label = (v) => typeof v === 'string' && v.trim() && v.length <= 512 && !/[\r\n\0]/.test(v);
const http = (v) => {
  if (!label(v) || !URL.canParse(v)) return false;
  const u = new URL(v);
  return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password;
};

export function parseOptions(raw, errors) {
  const check = (ok, field) => {
    if (!ok) throw new Error(field);
  };
  const fields = (v, names, path) => check(object(v) && Object.keys(v).every(k => names.includes(k)), path);
  try {
    const o = JSON.parse(raw);
    const ranges = {
      cpu: 100, memory: 100, swap: 100, load: 10000, rss: 1000000, lag: 60000,
      certDays: 3650, diskHours: 8760, logMB: 100000, failures: 100, cooldownMinutes: 1440,
      maxRestarts: 10, retentionDays: 3650, rate: 100000,
    };
    const maps = ['tcp', 'tls', 'maintenance', 'runbooks', 'dependencies', 'public', 'logs'];
    const flags = ['host', 'reload'];
    fields(o, [...Object.keys(ranges), ...maps, ...flags, 'repair', 'channels', 'escalate', 'language', 'sqlite','slo','allocationMB','agents','agent','checks'], 'fields');
    validateExtensions(o,check);
    for (const [key, max] of Object.entries(ranges)) {
      if (key in o) check(Number.isInteger(o[key]) && o[key] >= 1 && o[key] <= max, key);
    }
    for (const flag of flags) if (flag in o) check(typeof o[flag] === 'boolean', flag);
    if ('language' in o) check(['ko', 'en'].includes(o.language), 'language');
    if ('sqlite' in o) check(label(o.sqlite), 'sqlite');
    for (const key of maps) {
      if (!(key in o)) continue;
      check(object(o[key]) && Object.keys(o[key]).length <= 64, key);
      for (const [name, value] of Object.entries(o[key])) {
        check(label(name) && label(value), key);
        if (key === 'maintenance') check(parseBusinessHours(value), key);
        if (key === 'runbooks') check(http(value), key);
        if (key === 'tcp' || key === 'tls') {
          const [host, port, extra] = value.split(':');
          check(/^[\w.-]+$/.test(host) && /^\d+$/.test(port) && +port > 0 && +port <= 65535 && extra === undefined, key);
        }
      }
    }
    for (const app of Object.keys(o.dependencies ?? {})) {
      const seen = new Set();
      for (let key = app; Object.hasOwn(o.dependencies, key); key = o.dependencies[key]) {
        check(!seen.has(key), 'dependencies');
        seen.add(key);
      }
    }
    if ('repair' in o) check(Array.isArray(o.repair) && o.repair.every(n => label(n) && /^[a-zA-Z_][\w.-]*$/.test(n) && !['all', 'pm2-monitor'].includes(n)), 'repair');
    if ('channels' in o) {
      check(Array.isArray(o.channels) && o.channels.length <= 16, 'channels');
      for (const c of o.channels) {
        fields(c, ['name','type','url','token','chat','from','to','template','escalationOnly'], 'channels');
        if ('escalationOnly' in c) check(typeof c.escalationOnly === 'boolean', 'channels');
        check(label(c.name) && /^[\w.-]+$/.test(c.name) &&
          ['telegram','teams','ntfy','gotify','smtp','custom'].includes(c.type), 'channels');
        if (c.type === 'smtp') check(label(c.from) && label(c.to) && label(c.url) && /^smtps?:\/\//.test(c.url) && URL.canParse(c.url), 'smtp');
        else if (c.type === 'telegram') check(label(c.chat) && label(c.token) && /^[\d]+:[\w-]+$/.test(c.token), 'telegram');
        else check(http(c.url), 'channels.url');
        if ('token' in c) check(label(c.token), 'channels.token');
        if (c.type === 'custom') check(object(c.template), 'template');
      }
    }
    if ('escalate' in o) {
      check(Array.isArray(o.escalate) && o.escalate.length <= 10, 'escalate');
      for (const stage of o.escalate) {
        fields(stage, ['minutes','channel'], 'escalate');
        check(Number.isInteger(stage.minutes) && stage.minutes > 0 && stage.minutes <= 43200 && label(stage.channel), 'escalate');
      }
    }
    return o;
  } catch (error) {
    errors.push('Invalid PLATFORM ' + (error instanceof SyntaxError ? 'JSON' : error.message) + '. See platform.example.json.');
    return {};
  }
}
