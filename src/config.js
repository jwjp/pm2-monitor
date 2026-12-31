import cron from 'node-cron';
import { parseOptions } from './options.js';
import { parseBusinessHours } from './hours.js';
import { canDetectGrowth } from './trends.js';

const TRUE_VALUES = ['1', 'true', 'yes', 'on'];
const FALSE_VALUES = ['0', 'false', 'no', 'off'];
const MINUTE_MS = 60 * 1000;
const MAX_PREVIEW_RUNS = 20000;
const LEGACY_MIN_REPEAT_MS = 5 * MINUTE_MS;

const SEVERITIES = ['danger', 'warning'];
const CHANNEL_TYPES = {
  slack: { label: 'Slack', valid: isValidSlackWebhookUrl, expected: 'a Slack Incoming Webhook URL (https://hooks.slack.com/services/...). Use --dry-run to test without Slack.' },
  discord: { label: 'Discord', valid: isValidDiscordWebhookUrl, expected: 'a Discord Webhook URL (https://discord.com/api/webhooks/...).' },
  webhook: { label: 'Webhook', valid: isHttpUrl, expected: 'an http:// or https:// URL.' },
};

export const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];
// PM2 statuses other than `online` that IGNORE_STATUSES may name.
export const IGNORABLE_STATUSES = ['stopped', 'stopping', 'launching', 'errored', 'one-launch-status', 'waiting restart'];

/**
 * Builds the runtime configuration from environment variables and CLI flags.
 * Invalid values are collected as errors instead of silently falling back, so
 * a typo in `.env` is reported at startup rather than hiding a wrong setting.
 */
export function loadConfig(env = process.env, argv = []) {
  const errors = [];
  const warnings = [];
  const flags = new Set(argv);
  const read = (name) => {
    const value = env[name];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
  };

  const string = (name, fallback) => read(name) ?? fallback;

  const number = (name, fallback, { min = 0, max = Infinity, integer = false } = {}) => {
    const raw = read(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      const kind = integer ? 'an integer' : 'a number';
      const range = max === Infinity ? `>= ${min}` : `between ${min} and ${max}`;
      errors.push(`${name} must be ${kind} ${range} (got "${raw}").`);
      return fallback;
    }
    return value;
  };

  const boolean = (name, fallback) => {
    const raw = read(name);
    if (raw === undefined) return fallback;
    const value = raw.toLowerCase();
    if (TRUE_VALUES.includes(value)) return true;
    if (FALSE_VALUES.includes(value)) return false;
    errors.push(`${name} must be true/false (got "${raw}").`);
    return fallback;
  };

  const list = (name, fallback) => {
    const raw = read(name);
    if (raw === undefined) return fallback;
    return raw.split(',').map((item) => item.trim()).filter(Boolean);
  };

  // THROTTLE_DURATION_MS is the 1.x name of ALERT_REPEAT_MS. It used to be a
  // short throttle (30000 in the old .env.example); read as a reminder interval,
  // such a value re-sends every ongoing alert at every check. Values below
  // LEGACY_MIN_REPEAT_MS are therefore ignored with a warning.
  const alertRepeatMs = () => {
    const fallback = 30 * MINUTE_MS;
    if (read('ALERT_REPEAT_MS') !== undefined) return number('ALERT_REPEAT_MS', fallback, { min: 0 });
    if (read('THROTTLE_DURATION_MS') === undefined) return fallback;

    const legacy = number('THROTTLE_DURATION_MS', fallback, { min: 0 });
    if (legacy > 0 && legacy < LEGACY_MIN_REPEAT_MS) {
      warnings.push(`THROTTLE_DURATION_MS=${legacy} is ignored: it now sets the reminder interval, and a value this short would repeat every alert at each check. Using ALERT_REPEAT_MS=${fallback}. Remove it or set ALERT_REPEAT_MS.`);
      return fallback;
    }
    warnings.push('THROTTLE_DURATION_MS is deprecated. Rename it to ALERT_REPEAT_MS.');
    return legacy;
  };

  const ignoreStatuses = () => {
    const values = list('IGNORE_STATUSES', []);
    const unknown = values.filter((value) => !IGNORABLE_STATUSES.includes(value));
    if (unknown.length > 0) {
      errors.push(`IGNORE_STATUSES may only contain ${IGNORABLE_STATUSES.join(', ')} (got "${unknown.join(', ')}").`);
      return [];
    }
    return values;
  };

  const allowedHosts = () => {
    const values = list('STATUS_ALLOWED_HOSTS', []).map((value) => value.toLowerCase());
    const invalid = values.filter((value) => !/^[a-z0-9._-]+$/.test(value));
    if (invalid.length > 0) {
      errors.push(`STATUS_ALLOWED_HOSTS must be host names without scheme or port, e.g. "monitor.example.com" (got "${invalid.join(', ')}").`);
    }
    return values;
  };

  const httpUrl = (name) => {
    const raw = read(name);
    if (raw === undefined) return undefined;
    if (!isHttpUrl(raw)) {
      errors.push(`${name} must be an http:// or https:// URL.`);
      return undefined;
    }
    return raw;
  };

  // "api:cpu=90:memoryMb=1024, worker:memoryMb=200". A missing part keeps the
  // global threshold. Names cannot contain ":" or "," — PM2 allows both, and
  // those names have to use the global threshold.
  const appThresholds = () => {
    const raw = read('APP_THRESHOLDS');
    const map = new Map();
    if (raw === undefined) return map;

    for (const entry of raw.split(',')) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const pieces = trimmed.split(':');
      const name = pieces[0].trim();
      const parts = pieces.slice(1).map((part) => part.trim());
      if (!name || parts.length === 0 || parts.some((part) => part === '')) {
        errors.push(`APP_THRESHOLDS entry "${trimmed}" must look like "app:cpu=90" or "app:cpu=90:memoryMb=1024".`);
        continue;
      }
      if (map.has(name)) {
        errors.push(`APP_THRESHOLDS lists "${name}" more than once.`);
        continue;
      }

      const override = {};
      let ok = true;
      for (const part of parts) {
        const match = /^(cpu|memoryMb)=(\d+(?:\.\d+)?)$/.exec(part);
        if (!match) {
          errors.push(`APP_THRESHOLDS entry "${trimmed}" has invalid part "${part}". Use cpu=<number> or memoryMb=<number>.`);
          ok = false;
          continue;
        }
        if (Object.hasOwn(override, match[1])) {
          errors.push(`APP_THRESHOLDS entry "${trimmed}" sets ${match[1]} more than once.`);
          ok = false;
          continue;
        }
        override[match[1]] = Number(match[2]);
      }
      if (ok) map.set(name, override);
    }
    return map;
  };

  const timeouts = {
    slack: number('SLACK_TIMEOUT_MS', 10 * 1000, { min: 1000 }),
    discord: number('DISCORD_TIMEOUT_MS', 10 * 1000, { min: 1000 }),
    webhook: number('WEBHOOK_TIMEOUT_MS', 10 * 1000, { min: 1000 }),
  };

  // SLACK_WEBHOOK_URL is the channel "Slack", SLACK_WEBHOOK_URL_OPS is "Slack.ops".
  const channels = () => Object.keys(env).sort().flatMap((variable) => {
    const match = /^(?:(SLACK|DISCORD)_)?WEBHOOK_URL(?:_([A-Z0-9_]+))?$/.exec(variable);
    const url = match && read(variable);
    if (!url) return [];
    const type = (match[1] ?? 'WEBHOOK').toLowerCase();
    const name = `${CHANNEL_TYPES[type].label}${match[2] ? `.${match[2].toLowerCase()}` : ''}`;
    return [{ name, type, variable, url, timeoutMs: timeouts[type], route: null }];
  });

  // "slack.ops:apps=api|worker:levels=danger". A channel without a route gets every alert.
  const applyRoutes = (targets) => {
    const raw = read('ALERT_ROUTES');
    if (raw === undefined) return;
    for (const entry of raw.split(',').map((item) => item.trim()).filter(Boolean)) {
      const [name, ...parts] = entry.split(':').map((part) => part.trim());
      const target = targets.find((channel) => channel.name.toLowerCase() === name.toLowerCase());
      if (!target) {
        errors.push(`ALERT_ROUTES names the channel "${name}", but no webhook is set for it (configured: ${targets.map((channel) => channel.name.toLowerCase()).join(', ') || 'none'}).`);
        continue;
      }
      if (target.route) {
        errors.push(`ALERT_ROUTES lists "${name}" more than once.`);
        continue;
      }
      const route = {};
      if (parts.length === 0) errors.push(`ALERT_ROUTES entry "${entry}" must look like "slack.ops:apps=api|worker:levels=danger".`);
      for (const part of parts) {
        const [, field, list] = /^(apps|levels)=(.+)$/.exec(part) ?? [];
        const values = (list ?? '').split('|').map((value) => value.trim()).filter(Boolean);
        const valid = values.length > 0 && !route[field] && (field === 'apps' || values.every((value) => SEVERITIES.includes(value)));
        if (valid) route[field] = values;
        else errors.push(`ALERT_ROUTES entry "${entry}" has invalid part "${part}". Use apps=<name>|<name> or levels=danger|warning, each once.`);
      }
      target.route = route;
    }
    if (targets.length > 0 && targets.every((channel) => channel.route)) {
      warnings.push('Every channel has an ALERT_ROUTES entry. Alerts that match none of them are only logged.');
    }
  };

  const businessHours = () => {
    const raw = read('BUSINESS_HOURS');
    if (raw === undefined) return null;
    const hours = parseBusinessHours(raw);
    if (!hours) {
      errors.push(`BUSINESS_HOURS must look like "1-5 08:00-20:00" (weekdays, start, end) (got "${raw}").`);
    } else if (read('CRON_SCHEDULE') === undefined) {
      warnings.push('BUSINESS_HOURS is set, but the default CRON_SCHEDULE only checks on weekdays from 8 to 19. Set CRON_SCHEDULE=* * * * * to check around the clock.');
    }
    return hours;
  };

  const runOnce = flags.has('--once') || boolean('RUN_ONCE', false);
  const dryRun = flags.has('--dry-run') || boolean('DRY_RUN', false);

  // Keep credentials and private probe URLs out of configuration errors.
  function targets(name, peer = false) {
    const result = new Map();
    try {
      const raw = JSON.parse(string(name, '{}'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 32) throw new Error();
      for (const [label, value] of Object.entries(raw)) {
        const address = peer ? value?.url : value;
        if (!label.trim() || label !== label.trim() || typeof address !== 'string') throw new Error();
        const url = new URL(address);
        if (!isHttpUrl(address) || url.username || url.password || url.hash) throw new Error();
        if (peer && (url.pathname !== '/' || url.search || Object.keys(value).some((k) => !['url', 'token'].includes(k)) ||
          (value.token !== undefined && (typeof value.token !== 'string' || !/^[!-~]+$/.test(value.token))))) throw new Error();
        result.set(label, value);
      }
    } catch {
      errors.push(name + ' must be a JSON object of up to 32 named ' +
        (peer ? 'servers with url (origin) and optional token.' : 'HTTP(S) URLs without credentials or fragments.'));
    }
    return result;
  }

  const config = {
    platform: parseOptions(string('PLATFORM', '{}'), errors),
    pm2Bin: string('PM2_BIN', process.platform === 'win32' ? 'pm2.cmd' : 'pm2'),
    schedule: string('CRON_SCHEDULE', '*/1 8-19 * * 1-5'),
    timezone: string('CRON_TIMEZONE', 'Asia/Seoul'),
    excludedApps: list('EXCLUDED_APPS', ['pm2-monitor', 'pm2-logrotate']),
    requiredApps: [...new Set(list('REQUIRED_APPS', []))],
    httpChecks: targets('HTTP_CHECKS'),
    httpTimeoutMs: number('HTTP_CHECK_TIMEOUT_MS', 5000, { min: 100, max: 60000, integer: true }),
    diskPaths: [...new Set(list('DISK_PATHS', []))],
    diskFreePercent: number('DISK_MIN_FREE_PERCENT', 10, { min: 1, max: 95 }),
    anomalySigma: number('ANOMALY_SIGMA', 0, { min: 0, max: 20 }),
    reports: [...new Set(list('REPORTS', []))],
    peers: targets('MONITOR_PEERS', true),
    // Statuses that are not reported, e.g. `stopped` for apps stopped on purpose.
    ignoreStatuses: ignoreStatuses(),
    // Only used on Windows: read CPU/memory from the OS when PM2 reports 0.
    windowsUsageFallback: boolean('WINDOWS_USAGE_FALLBACK', true),
    runOnce,
    dryRun,
    channels: channels(),
    // Outside these hours only `danger` alerts are sent; the rest wait for a
    // summary. A one-off run could not send that summary, so it ignores them.
    businessHours: runOnce ? null : businessHours(),
    thresholds: {
      cpu: number('CPU_THRESHOLD', 80, { min: 0 }),
      memoryMb: number('MEMORY_THRESHOLD_MB', 450, { min: 0 }),
    },
    // App name -> { cpu?, memoryMb? }. Absent fields use `thresholds`.
    appThresholds: appThresholds(),
    resourceAlertSamples: number('RESOURCE_ALERT_SAMPLES', 2, { min: 1, integer: true }),
    // An open CPU/memory alert clears only at or below this share of its threshold,
    // so usage hovering around the threshold is one alert instead of many.
    resourceClearPercent: number('RESOURCE_CLEAR_PERCENT', 90, { min: 1, max: 100 }),
    // Alert when memory keeps rising by this much over the window; 0 = off.
    memoryGrowth: {
      percent: number('MEMORY_GROWTH_PERCENT', 0, { min: 0 }),
      windowMs: number('MEMORY_GROWTH_WINDOW_MS', 6 * 60 * MINUTE_MS, { min: 30 * MINUTE_MS }),
    },
    alertRepeatMs: alertRepeatMs(),
    // More alerts of one kind than this in one check are sent as one message; 0 = never.
    alertGroupThreshold: number('ALERT_GROUP_THRESHOLD', 5, { min: 0, integer: true }),
    muteFile: string('MUTE_FILE', './monitor-mutes.json'),
    // How long an app must stay up after a restart before its incident closes.
    // A restart within this period is a relapse of the same incident.
    incidentStableMs: number('INCIDENT_STABLE_MS', 10 * MINUTE_MS, { min: 0 }),
    // Lines of the app's error log attached to restart alerts; 0 = off, as logs may hold secrets.
    restartLogLines: number('RESTART_LOG_LINES', 0, { min: 0, max: 50, integer: true }),
    // Pinged after every successful check, so an external service notices when the monitor stops.
    heartbeat: {
      url: httpUrl('HEARTBEAT_URL'),
      timeoutMs: number('HEARTBEAT_TIMEOUT_MS', 10 * 1000, { min: 1000 }),
      // Stop pinging after this many checks in a row whose alerts reached no channel; 0 = off.
      pauseAfterFailures: number('HEARTBEAT_PAUSE_AFTER_FAILURES', 0, { min: 0, integer: true }),
    },
    recheck: {
      intervalMs: number('RECHECK_INTERVAL_MS', 5 * 1000, { min: 1000 }),
      maxAttempts: number('RECHECK_MAX_ATTEMPTS', 12, { min: 1, integer: true }),
    },
    web: {
      enabled: boolean('WEB_ENABLED', true),
      host: string('HOST', '127.0.0.1'),
      port: number('PORT', 3031, { min: 0, max: 65535, integer: true }),
      token: read('STATUS_TOKEN'),
      admin: read('ADMIN_TOKEN'),
      staleAfterMs: number('STATUS_STALE_AFTER_MS', 0, { min: 0, max: Number.MAX_SAFE_INTEGER, integer: true }),
      // Host headers accepted besides loopback names while no token is set.
      allowedHosts: allowedHosts(),
      historyFile: string('STATUS_LOG_FILE', './status-history.json'),
      maxHistory: number('MAX_HISTORY', 1440, { min: 1, integer: true }),
      saveIntervalMs: number('STATUS_SAVE_INTERVAL_MS', 5 * MINUTE_MS, { min: 0 }),
    },
    // Alert and incident state. Separate from the status history: it has to
    // land even when the HTTP endpoint is off, and one-off runs must not write it.
    state: {
      file: string('STATE_FILE', './monitor-state.json'),
      saveIntervalMs: number('STATE_SAVE_INTERVAL_MS', 0, { min: 0 }),
    },
  };

  const names = new Set(config.channels.map(c => c.name.toLowerCase()));
  for (const c of config.platform.channels ?? []) {
    if (names.has(c.name.toLowerCase())) errors.push('Duplicate PLATFORM channel name.');
    names.add(c.name.toLowerCase());
    config.channels.push({ ...c, route: null });
  }
  if (config.web.admin && (!config.web.token || config.web.admin === config.web.token || config.web.admin.length < 16)) {
    errors.push('ADMIN_TOKEN needs at least 16 characters and a separate STATUS_TOKEN.');
  }
  for (const app of config.platform.repair ?? []) {
    if (!config.httpChecks.has(app)) errors.push('PLATFORM repair requires an HTTP_CHECKS target.');
  }
  for (const stage of config.platform.escalate ?? []) {
    if (!config.channels.some(c => c.name === stage.channel)) errors.push('Unknown escalation channel.');
  }
  applyRoutes(config.channels);
  if (config.reports.some((period) => !['daily', 'weekly','monthly'].includes(period))) errors.push('REPORTS accepts daily,weekly,monthly.');
  for(const p of Object.values(config.platform.agents??{})){
    if([config.web.token,config.web.admin].includes(p.key))errors.push('Agent keys must differ from access tokens.');
  }
  if(config.platform.agents&&!config.web.enabled)errors.push('PLATFORM.agents requires WEB_ENABLED.');
  if(config.platform.agent&&[config.web.token,config.web.admin].includes(config.platform.agent.key))errors.push('Agent keys must differ from access tokens.');
  if ([...config.requiredApps, ...config.httpChecks.keys()].some((app) => config.excludedApps.includes(app))) {
    errors.push('REQUIRED_APPS and HTTP_CHECKS must not target EXCLUDED_APPS.');
  }
  if (config.anomalySigma && config.web.maxHistory < 20) errors.push('ANOMALY_SIGMA needs MAX_HISTORY >= 20.');
  if (config.peers.size && !config.web.enabled) warnings.push('MONITOR_PEERS needs the status server.');
  if (config.memoryGrowth.percent > 0 && !config.web.enabled) {
    errors.push('MEMORY_GROWTH_PERCENT needs the status history. Set WEB_ENABLED=true.');
  }
  if (!dryRun) {
    if (config.channels.length === 0) {
      errors.push(`SLACK_WEBHOOK_URL must be ${CHANNEL_TYPES.slack.expected} DISCORD_WEBHOOK_URL or WEBHOOK_URL can be used instead.`);
    }
    for (const { type, variable, url } of config.channels) {
      if (variable && !CHANNEL_TYPES[type].valid(url)) errors.push(`${variable} must be ${CHANNEL_TYPES[type].expected}`);
    }
  }
  if (!cron.validate(config.schedule)) {
    errors.push(`CRON_SCHEDULE is not a valid cron expression: "${config.schedule}".`);
  }
  if (!isValidTimezone(config.timezone)) {
    errors.push(`CRON_TIMEZONE is not a valid IANA time zone: "${config.timezone}".`);
  }

  if (errors.length === 0 && !runOnce && config.memoryGrowth.percent > 0 && !coversGrowthWindow(config)) {
    warnings.push(`MEMORY_GROWTH_PERCENT has no effect: MAX_HISTORY=${config.web.maxHistory} checks on CRON_SCHEDULE="${config.schedule}" never cover MEMORY_GROWTH_WINDOW_MS=${config.memoryGrowth.windowMs}. Change one of them, for example raise MAX_HISTORY or shorten the window.`);
  }

  return { config, errors, warnings };
}

function coversGrowthWindow({ schedule, timezone, memoryGrowth: { windowMs }, web: { maxHistory } }) {
  const task = cron.createTask(schedule, () => {}, { timezone });
  // More than one history length, because the next checks may be the last ones before a night.
  const count = Math.min(3 * (maxHistory + 1), MAX_PREVIEW_RUNS);
  const runs = task.getNextRuns(count).map((date) => date.getTime());
  task.destroy();
  // Too short a preview to judge, with a very long history: no false warning.
  if (count === MAX_PREVIEW_RUNS && runs.at(-1) - runs[0] < 2 * windowMs) return true;
  return canDetectGrowth(runs, { maxHistory, windowMs });
}

export function isValidSlackWebhookUrl(value) {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'hooks.slack.com' && url.pathname.startsWith('/services/');
  } catch {
    return false;
  }
}

export function isValidDiscordWebhookUrl(value) {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      (url.hostname === 'discord.com' || url.hostname === 'discordapp.com') &&
      url.pathname.startsWith('/api/webhooks/');
  } catch {
    return false;
  }
}

export function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

export function isValidTimezone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.includes(host);
}
