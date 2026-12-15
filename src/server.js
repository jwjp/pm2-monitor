import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isLoopbackHost } from './config.js';
import { renderDashboardHtml } from './dashboard.js';
import { buildTrends } from './trends.js';

const NO_ALERTS = { alerts: [], incidents: [], muted: [], channels: {} };
// The page is self-contained: inline code only, requests only to this server, no framing.
const DASHBOARD_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

/**
 * HTTP endpoints:
 *   GET /                    web dashboard (HTML)
 *   GET /dashboard           web dashboard (HTML)
 *   GET /healthz             liveness plus the time of the last completed check
 *   GET /metrics             metrics in the Prometheus text format
 *   GET /alerts              open alerts, incidents, mutes and delivery counters
 *   GET /status[?limit=N]    status history, newest first (array)
 *   GET /status/latest       the most recent snapshot, or null
 *   GET /status/trends[?limit=N]  CPU and memory series of the last N snapshots
 */
export function createStatusServer({ host, port, token, history, getState, getAlerts = () => NO_ALERTS, logger = console }) {
  const server = http.createServer((req, res) => {
    try {
      route(req, res);
    } catch (error) {
      logger.error(`[Error] Status request failed: ${error.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal Server Error' });
      else res.destroy();
    }
  });

  function route(req, res) {
    // A fixed base keeps a malformed Host header from throwing.
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (!['/', '/dashboard', '/healthz', '/metrics', '/alerts', '/status', '/status/latest', '/status/trends'].includes(path)) {
      sendJson(res, 404, { error: 'Not Found' });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }
    if (path === '/' || path === '/dashboard') {
      sendHtml(res, 200, renderDashboardHtml({ host, port }));
      return;
    }
    if (path === '/healthz') {
      // App names are only shown to clients that may also read /status.
      const { watchingRestarts, ...state } = getState();
      const deliveryOk = Object.values(getAlerts().channels).every((channel) => channel.consecutiveFailures === 0);
      sendJson(res, 200, { ok: true, ...state, deliveryOk, ...(isAuthorized(req) ? { watchingRestarts } : {}) });
      return;
    }
    if (!isAuthorized(req)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    if (path === '/metrics') {
      const snapshot = history?.list(1)[0] ?? null;
      const state = getState();
      sendText(res, 200, formatPrometheusMetrics({ snapshot, state, ...getAlerts() }), 'text/plain; version=0.0.4; charset=utf-8');
      return;
    }
    if (path === '/alerts') {
      sendJson(res, 200, getAlerts());
      return;
    }
    if (path === '/status/latest') {
      sendJson(res, 200, history.list(1)[0] ?? null);
      return;
    }

    const limitParam = url.searchParams.get('limit');
    const limit = limitParam === null ? undefined : Number(limitParam);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      sendJson(res, 400, { error: 'limit must be a positive integer.' });
      return;
    }
    const snapshots = history.list(limit);
    sendJson(res, 200, path === '/status/trends' ? buildTrends(snapshots) : snapshots);
  }

  function isAuthorized(req) {
    // Without a token, history is served only on a loopback bind address.
    if (!token) return isLoopbackHost(host);
    // Hashing gives both sides the same length, which timingSafeEqual requires.
    const sha256 = (value) => createHash('sha256').update(value).digest();
    return timingSafeEqual(sha256(req.headers.authorization || ''), sha256(`Bearer ${token}`));
  }

  return server;
}

export function formatPrometheusMetrics({ snapshot, state, alerts = [], channels = {}, now = Date.now() }) {
  const lines = [
    '# HELP pm2_monitor_up 1 if the PM2 monitor is running.',
    '# TYPE pm2_monitor_up gauge',
    'pm2_monitor_up 1',
    '# HELP pm2_monitor_watching_restarts Current number of apps being watched for stability.',
    '# TYPE pm2_monitor_watching_restarts gauge',
    `pm2_monitor_watching_restarts ${(state?.watchingRestarts || []).length}`,
  ];

  if (state?.lastCycleAt) {
    const timestampSec = Math.floor(new Date(state.lastCycleAt).getTime() / 1000);
    lines.push(
      '# HELP pm2_monitor_last_check_timestamp_seconds Epoch timestamp of the last completed check.',
      '# TYPE pm2_monitor_last_check_timestamp_seconds gauge',
      `pm2_monitor_last_check_timestamp_seconds ${timestampSec}`,
    );
  }

  if (typeof state?.lastCheckOk === 'boolean') {
    lines.push(
      '# HELP pm2_monitor_last_check_success 1 if the last check could read the PM2 process list, 0 if not.',
      '# TYPE pm2_monitor_last_check_success gauge',
      `pm2_monitor_last_check_success ${state.lastCheckOk ? 1 : 0}`,
    );
  }

  lines.push(
    '# HELP pm2_monitor_open_alerts Current number of open alert conditions.',
    '# TYPE pm2_monitor_open_alerts gauge',
    `pm2_monitor_open_alerts ${alerts.length}`,
  );
  const channelStats = Object.entries(channels);
  if (channelStats.length > 0) {
    lines.push(
      '# HELP pm2_monitor_notifications_total Attempts to send a notification, by channel and result.',
      '# TYPE pm2_monitor_notifications_total counter',
      ...channelStats.flatMap(([name, { sent, failed }]) => [
        `pm2_monitor_notifications_total{channel="${escapeProm(name)}",result="sent"} ${sent}`,
        `pm2_monitor_notifications_total{channel="${escapeProm(name)}",result="failed"} ${failed}`,
      ]),
      '# HELP pm2_monitor_notifications_pending Notifications waiting to be sent to a channel again.',
      '# TYPE pm2_monitor_notifications_pending gauge',
      ...channelStats.map(([name, { pending }]) => `pm2_monitor_notifications_pending{channel="${escapeProm(name)}"} ${pending}`),
    );
  }

  // After a failed check, or before the first one, the newest snapshot is old.
  // Leaving its values out makes them absent in Prometheus instead of wrong.
  const processes = state?.lastCheckOk ? snapshot?.processes || [] : [];
  if (processes.length > 0) {
    lines.push(
      '# HELP pm2_process_status Process online status (1=online, 0=other).',
      '# TYPE pm2_process_status gauge',
    );
    for (const p of processes) {
      lines.push(`pm2_process_status{app="${escapeProm(p.name)}",pm_id="${p.pm_id}",status="${escapeProm(p.status)}"} ${p.status === 'online' ? 1 : 0}`);
    }

    lines.push(
      '# HELP pm2_process_cpu_percent Process CPU usage percent.',
      '# TYPE pm2_process_cpu_percent gauge',
    );
    for (const p of processes) {
      if (p.cpu !== null && p.cpu !== undefined) {
        lines.push(`pm2_process_cpu_percent{app="${escapeProm(p.name)}",pm_id="${p.pm_id}"} ${p.cpu}`);
      }
    }

    lines.push(
      '# HELP pm2_process_memory_bytes Process memory usage in bytes.',
      '# TYPE pm2_process_memory_bytes gauge',
    );
    for (const p of processes) {
      if (p.memory !== null && p.memory !== undefined) {
        lines.push(`pm2_process_memory_bytes{app="${escapeProm(p.name)}",pm_id="${p.pm_id}"} ${Math.round(p.memory * 1024 * 1024)}`);
      }
    }

    lines.push(
      '# HELP pm2_process_restarts_total Process restart count.',
      '# TYPE pm2_process_restarts_total counter',
    );
    for (const p of processes) {
      lines.push(`pm2_process_restarts_total{app="${escapeProm(p.name)}",pm_id="${p.pm_id}"} ${p.restarts || 0}`);
    }

    lines.push(
      '# HELP pm2_process_uptime_seconds Process uptime in seconds.',
      '# TYPE pm2_process_uptime_seconds gauge',
    );
    for (const p of processes) {
      if (p.uptimeStartedAt && p.status === 'online') {
        const uptime = Math.max(0, Math.floor((now - p.uptimeStartedAt) / 1000));
        lines.push(`pm2_process_uptime_seconds{app="${escapeProm(p.name)}",pm_id="${p.pm_id}"} ${uptime}`);
      }
    }
  }

  return lines.join('\n') + '\n';
}

function escapeProm(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(res.req?.method === 'HEAD' ? undefined : payload);
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(res.req?.method === 'HEAD' ? undefined : text);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    ...DASHBOARD_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
  });
  res.end(res.req?.method === 'HEAD' ? undefined : html);
}
