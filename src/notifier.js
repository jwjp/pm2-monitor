import axios from 'axios';
import { deliver, localize, redact } from './delivery.js';

const LEVELS = {
  good: { color: 'good', discordColor: 0x2eb886, icon: ':white_check_mark:' },
  warning: { color: 'warning', discordColor: 0xdaa038, icon: ':warning:' },
  danger: { color: 'danger', discordColor: 0xa30200, icon: ':rotating_light:' },
};

// Alerts kept per channel while it cannot be reached; the oldest are dropped first.
const MAX_PENDING = 100;
// The channel refuses this payload and always will, so sending it again is pointless.
const REJECTED_STATUSES = [400, 413, 422];

/**
 * Sends alerts to the configured channels ({ name, type, url, timeoutMs, route }).
 * A channel with a `route` only gets alerts that match its `apps` and `levels`;
 * levels are compared with the `severity` of the problem, so a channel that was
 * told about a problem also hears that it is over. In dry-run mode alerts are only logged,
 * which makes it easy to try the monitor without a webhook. `send` never throws.
 * It resolves to true when at least one channel has the alert (or it was logged
 * in dry-run mode). A channel that missed it gets it later from its own queue
 * (`flushPending`), so the channels that work do not receive it twice. When no
 * channel has it, nothing is queued: the caller sees false and retries.
 */
export function createNotifier({
  channels: targets = [],
  dryRun = false,
  timezone,
  logger = console,
  post = axios.post,
  language = 'en',
  archive,
}) {
  const channels = new Map();
  for (const target of targets) addChannel(target);

  return {
    // `apps` is null for alerts about the monitor itself, which every app filter lets through.
    async send({ app, title, message, level = 'danger', severity = level === 'warning' ? 'warning' : 'danger', apps = [app], now = new Date(), only }) {
      message = redact(message);
      const prefix = dryRun ? '[Notify:dry-run]' : '[Notify]';
      logger.log(`${prefix} ${level.toUpperCase()} [${app}] ${title}: ${message.replace(/\n/g, ' | ')}`);
      if (dryRun || channels.size === 0) return true;

      const alert = { app, title, message, level, severity, apps, at: now.getTime() };
      const matching = only ? [channels.get(only)].filter(Boolean) : [...channels.values()].filter(({ route, escalationOnly }) => !escalationOnly && matchesRoute(route, alert));
      if (only && !matching.length) return false;
      if (matching.length === 0) {
        logger.warn(`[Notify] No channel in ALERT_ROUTES matches "${title}" for ${app}.`);
        return true;
      }
      const results = await Promise.all(matching.map(async (channel) => ({ channel, result: await channel.send(alert) })));
      if (!results.some(({ result }) => result === 'sent')) return false;
      for (const { channel, result } of results) {
        if (result === 'failed') channel.enqueue(alert);
      }
      return true;
    },

    /** Tries the queued alerts of every channel again, oldest first. */
    async flushPending() {
      await Promise.all([...channels.values()].map((channel) => channel.flush()));
    },

    /** Delivery counters by channel name, since this process started. */
    getStats() {
      return Object.fromEntries([...channels].map(([name, { stats, pending }]) => [name, { ...stats, pending: pending.length }]));
    },

    /** Queued alerts by channel name, as plain data for the state file. */
    exportPending() {
      return Object.fromEntries([...channels].filter(([, { pending }]) => pending.length > 0).map(([name, { pending }]) => [name, [...pending]]));
    },

    /** Restores `exportPending` data. Malformed alerts and unknown channels are skipped. */
    importPending(saved) {
      if (!saved || typeof saved !== 'object') return;
      for (const [name, channel] of channels) {
        if (!Array.isArray(saved[name])) continue;
        for (const alert of saved[name]) {
          if (isAlert(alert)) channel.enqueue(alert);
        }
      }
    },
  };

  function addChannel(target) {
    const { name, type, url, timeoutMs: timeout = 10 * 1000, route = null } = target;
    const buildPayload = PAYLOADS[type];
    const pending = [];
    const stats = { sent: 0, failed: 0, consecutiveFailures: 0 };
    // One request at a time per channel keeps alerts in order, and keeps a check
    // and a restart watch from sending the same queued alert twice.
    let queue = Promise.resolve();
    const serialize = (task) => {
      const run = queue.then(task);
      queue = run.catch(() => {});
      return run;
    };

    async function attempt(alert) {
      try {
        const options = { timeout, maxRedirects: 0, validateStatus: (status) => status >= 200 && status < 300 };
        const translated = localize({ ...alert, message: redact(alert.message) }, language);
        if (buildPayload) await post(url, buildPayload({ ...translated, now: new Date(alert.at), timezone }), options);
        else await deliver(target, translated, post, options);
        stats.sent += 1;
        stats.consecutiveFailures = 0;
        return 'sent';
      } catch (error) {
        stats.failed += 1;
        stats.consecutiveFailures += 1;
        logger.error(`[Error] Failed to send ${name} notification "${alert.title}" for ${alert.app} (${error.response?.status ?? 'transport error'}).`);
        await archive?.(name, alert).catch(() => logger.error('[Error] Cannot archive failed notification.'));
        return REJECTED_STATUSES.includes(error.response?.status) ? 'rejected' : 'failed';
      }
    }

    async function drain() {
      while (pending.length > 0) {
        if (await attempt(pending[0]) === 'failed') return false;
        pending.shift();
      }
      return true;
    }

    channels.set(name, {
      escalationOnly: target.escalationOnly,
      route,
      pending,
      stats,
      flush: () => serialize(drain),
      // Queued alerts go first. If they still fail, a new one would only wait for another timeout.
      send: (alert) => serialize(async () => (await drain() ? attempt(alert) : 'failed')),
      enqueue(alert) {
        pending.push(alert);
        if (pending.length <= MAX_PENDING) return;
        const dropped = pending.shift();
        logger.error(`[Error] Too many undelivered ${name} notifications. Dropped "${dropped.title}" for ${dropped.app}.`);
      },
    });
  }
}

function matchesRoute(route, { severity, apps }) {
  if (route?.levels && !route.levels.includes(severity)) return false;
  return !route?.apps || apps === null || apps.some((app) => route.apps.includes(app));
}

function isAlert(value) {
  return Boolean(value) && ['app', 'title', 'message', 'level'].every((key) => typeof value[key] === 'string') && Number.isFinite(value.at);
}

export function buildSlackPayload({ app, title, message, level, now, timezone }) {
  const { color, icon } = LEVELS[level] || LEVELS.danger;
  const header = truncate(`${icon} [PM2] ${title}`, 150);

  return {
    // The fallback text is parsed as mrkdwn too, so an app name like <!channel> must not ping anyone.
    text: escapeMrkdwn(`[PM2] ${title}: ${app}`),
    attachments: [{
      color,
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: header, emoji: true } },
        {
          type: 'section',
          fields: [
            { type: 'mrkdwn', text: `*App:*\n\`${escapeMrkdwn(app)}\`` },
            { type: 'mrkdwn', text: `*Time:*\n${formatTime(now, timezone)}` },
          ],
        },
        { type: 'divider' },
        { type: 'section', text: { type: 'mrkdwn', text: truncate(escapeMrkdwn(message), 3000) } },
      ],
    }],
  };
}

export function buildDiscordPayload({ app, title, message, level, now, timezone }) {
  const { discordColor, icon } = LEVELS[level] || LEVELS.danger;
  return {
    content: `[PM2] ${title}: ${app}`,
    // An app named @everyone must not ping anyone.
    allowed_mentions: { parse: [] },
    embeds: [{
      title: truncate(`${icon} [PM2] ${title}`, 256),
      description: truncate(message, 4000),
      color: discordColor,
      fields: [
        { name: 'App', value: `\`${app}\``, inline: true },
        { name: 'Time', value: formatTime(now, timezone), inline: true },
      ],
      timestamp: (now instanceof Date ? now : new Date(now)).toISOString(),
    }],
  };
}

/** Plain JSON for other tools (n8n, Zapier, your own service). */
export function buildWebhookPayload({ app, apps = [app], title, message, level, severity, now }) {
  return { source: 'pm2-monitor', app, apps, title, message, level, severity, timestamp: now.toISOString() };
}

const PAYLOADS = { slack: buildSlackPayload, discord: buildDiscordPayload, webhook: buildWebhookPayload };

export function formatTime(date, timezone) {
  return date.toLocaleString('en-US', { timeZone: timezone, timeZoneName: 'short' });
}

function escapeMrkdwn(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
