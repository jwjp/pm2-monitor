import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isLoopbackHost } from './config.js';
import { DASHBOARD_HTML } from './dashboard.js';
import { buildTrends } from './trends.js';
import { consolePage, publicPage } from './console.js';
import { workspacePage } from './workspace.js';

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
 *   GET /healthz             liveness plus the time of the last successful check
 *   GET /readyz              readiness of PM2 polling and notification delivery
 *   GET /metrics             metrics in the Prometheus text format
 *   GET /alerts              open alerts, incidents, mutes and delivery counters
 *   GET /operations          local checks, report buckets and notification timeline
 *   GET /overview            aggregate counts for other monitors
 *   GET /fleet               summaries of configured peers, never recursive
 *   GET /status[?limit=N]    status history, newest first (array)
 *   GET /status/latest       the most recent snapshot, or null
 *   GET /status/trends[?limit=N]  CPU and memory series of the last N snapshots
 */
export function createStatusServer({ host, token, allowedHosts = [], history, getState, getAlerts = () => NO_ALERTS, logger = console,
  getOperations = () => ({}), getFleet = async () => [], staleAfterMs = 0, now = Date.now,
  admin, rate = 600, archive, acknowledge, publicStatus,platform }) {
  const clients = new Set();
  const limits = new Map();
  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (error) {
      logger.error(`[Error] Status request failed: ${error.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal Server Error' });
      else res.destroy();
    }
  });

  server.on('snapshot', () => {
    for (const client of clients) client.write('data: refresh\n\n');
  });

  async function route(req, res) {
    const ip = req.socket.remoteAddress;
    const time = now();
    const bucket = limits.get(ip);
    if (!bucket || bucket.until <= time) {
      if (limits.size >= 4096) limits.delete(limits.keys().next().value);
      limits.set(ip, { until: time + 60000, count: 1 });
    } else if (++bucket.count > rate) {
      res.setHeader('Retry-After', Math.ceil((bucket.until - time) / 1000));
      return sendJson(res, 429, { error: 'Too many requests' });
    }
    // A fixed base keeps a malformed Host header from throwing.
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if(path==='/admin/settings'||path.startsWith('/agent/')){
      const name=path.startsWith('/agent/')?path.slice(7):null;
      if(!platform||(name!==null?!platform.hub.authorized(name,req.headers.authorization):!admin||!matches(req,admin)))return sendJson(res,403,{error:'Access denied'});
      if(name===null&&req.method==='GET')return sendJson(res,200,platform.settings.view());
      if(req.method!=='POST')return sendJson(res,405,{error:'POST required'});
      let body='';
      for await(const chunk of req.setEncoding('utf8')){
        body+=chunk;
        if(body.length>65536)return sendJson(res,413,{error:'Request too large'});
      }
      let input;
      try{input=JSON.parse(body);}catch{return sendJson(res,400,{error:'Bad JSON'});}
      if(name!==null){
        const ok=await platform.ingest(name,input);
        return sendJson(res,ok?200:400,{ok});
      }
      const data=await platform.settings.change(input,ip);
      return sendJson(res,data.error?400:200,data);
    }
    if (path === '/admin/ack') {
      if (!admin || !acknowledge || !matches(req, admin)) return sendJson(res, 403, { error: 'Admin token required' });
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST required' });
      let body = '';
      for await (const part of req.setEncoding('utf8')) {
        body += part;
        if (body.length > 2048) return sendJson(res, 413, { error: 'Too large' });
      }
      let data;
      try { data = JSON.parse(body); } catch { return sendJson(res, 400, { error: 'Bad JSON' }); }
      const ok = typeof data?.owner === 'string' && await acknowledge(data.id, data.owner);
      return sendJson(res, ok ? 200 : 400, { ok });
    }

    if (!['/', '/dashboard', '/healthz', '/readyz', '/metrics', '/alerts', '/operations', '/overview', '/fleet',
      '/workspace','/quality','/console', '/events', '/aggregate', '/public', '/public.json', '/status', '/status/latest', '/status/trends'].includes(path)) {
      sendJson(res, 404, { error: 'Not Found' });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }
    if(path==='/workspace')return send(res,200,workspacePage,'text/html; charset=utf-8',DASHBOARD_HEADERS);
    if (path === '/public' || path === '/public.json') {
      if (!publicStatus) return sendJson(res, 404, { error: 'Not Found' });
      if (path === '/public') return send(res, 200, publicPage, 'text/html; charset=utf-8', DASHBOARD_HEADERS);
      const state = getState();
      const fresh = state.lastCheckOk && !readiness(state, {}, now(), staleAfterMs).stale;
      return sendJson(res, 200, publicStatus().map(s => ({ ...s, status: fresh ? s.status : 'unknown' })));
    }
    if (path === '/console') return send(res, 200, consolePage, 'text/html; charset=utf-8', DASHBOARD_HEADERS);
    if (path === '/' || path === '/dashboard') {
      send(res, 200, DASHBOARD_HTML, 'text/html; charset=utf-8', DASHBOARD_HEADERS);
      return;
    }
    if (path === '/healthz' || path === '/readyz') {
      // App names are only shown to clients that may also read /status.
      const state = getState();
      const { ready, stale, deliveryOk } = readiness(state, getAlerts().channels, now(), staleAfterMs);
      if (path === '/readyz') {
        sendJson(res, ready ? 200 : 503, { ok: ready, lastCheckOk: state.lastCheckOk, stale, deliveryOk });
        return;
      }
      const { watchingRestarts, ...publicState } = state;
      sendJson(res, 200, { ok: true, ...publicState, deliveryOk, ...(staleAfterMs ? { stale } : {}), ...(isAuthorized(req) ? { watchingRestarts } : {}) });
      return;
    }
    if (!token && isLoopbackHost(host) && !isAllowedHost(req.headers.host)) {
      sendJson(res, 403, { error: 'Host not allowed. Set STATUS_TOKEN, or add this host name to STATUS_ALLOWED_HOSTS.' });
      return;
    }
    if (!isAuthorized(req)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    if(path==='/quality'){
      const month=url.searchParams.get('month');
      if(month!==null&&!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return sendJson(res,400,{error:'Expected YYYY-MM'});
      return sendJson(res,200,platform?.quality(month??undefined)??[]);
    }
    if (path === '/events') {
      if (clients.size >= 64) return sendJson(res, 503, { error: 'Stream limit reached' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      if (req.method === 'HEAD') return res.end();
      clients.add(res);
      res.write(': connected\n\n');
      const pulse = setInterval(() => {
        if (!res.write(': keepalive\n\n')) res.destroy();
      }, 20000);
      res.on('close', () => { clearInterval(pulse); clients.delete(res); });
      return;
    }
    if (path === '/aggregate') {
      if (!archive) return sendJson(res, 404, { error: 'SQLite disabled' });
      return sendJson(res, 200, archive.aggregate(url.searchParams.get('interval')));
    }
    if (path === '/operations') {
      sendJson(res, 200, getOperations());
      return;
    }
    if (path === '/fleet') {
      sendJson(res, 200, [...await getFleet(),...platform?.hub.status()??[]]);
      return;
    }
    if (path === '/overview') {
      const state = getState();
      const { alerts, incidents, channels } = getAlerts();
      const { ready } = readiness(state, channels, now(), staleAfterMs);
      const processes = history.list(1)[0]?.processes ?? [];
      const totals = {};
      if (ready) for (const field of ['cpu','memory']) {
        const readings = processes.map(p => p[field]).filter(Number.isFinite);
        if (readings.length) totals[field] = Math.round(readings.reduce((a,b) => a + b,0) * 100) / 100;
      }
      sendJson(res, 200, {
        ...totals,
        ready, lastCycleAt: state.lastCycleAt, problems: alerts.length + incidents.length,
        total: processes.length, online: processes.filter((p) => p.status === 'online').length,
      });
      return;
    }
    if (path === '/metrics') {
      const snapshot = history?.list(1)[0] ?? null;
      const state = getState();
      send(res, 200, formatPrometheusMetrics({ snapshot, state, ...getAlerts(), now: now(), staleAfterMs }), 'text/plain; version=0.0.4; charset=utf-8');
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
    if (!token) return isLoopbackHost(host) && isAllowedHost(req.headers.host);
    return matches(req, token) || (admin && matches(req, admin));
  }

  function matches(req, token) {
    // Hashing gives both sides the same length, which timingSafeEqual requires.
    const sha256 = (value) => createHash('sha256').update(value).digest();
    return timingSafeEqual(sha256(req.headers.authorization || ''), sha256(`Bearer ${token}`));
  }

  // Any web page can point its own domain at 127.0.0.1 (DNS rebinding) and then
  // read a loopback server from the visitor's browser. The Host header still
  // names that domain. Browsers always send it; clients without one are not affected.
  function isAllowedHost(header) {
    if (header === undefined) return true;
    try {
      const name = new URL(`http://${header}`).hostname.replace(/^\[|\]$/g, '');
      return isLoopbackHost(name) || allowedHosts.includes(name);
    } catch {
      return false;
    }
  }

  return server;
}

function readiness(state, channels, now, staleAfterMs) {
  const deliveryOk = Object.values(channels).every((channel) => channel.consecutiveFailures === 0);
  const age = now - Date.parse(state?.lastCycleAt);
  const stale = staleAfterMs > 0 && (!Number.isFinite(age) || age > staleAfterMs);
  return { deliveryOk, stale, ready: state?.lastCheckOk === true && !stale && deliveryOk };
}

/** Metrics in the Prometheus text format. A metric without samples is left out. */
export function formatPrometheusMetrics({ snapshot, state, alerts = [], channels = {}, now = Date.now(), staleAfterMs = 0 }) {
  const lines = [];
  const metric = (name, type, help, samples) => {
    if (samples.length === 0) return;
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, value] of samples) {
      const text = Object.entries(labels).map(([label, item]) => `${label}="${escapeProm(item)}"`).join(',');
      lines.push(`${name}${text && `{${text}}`} ${value}`);
    }
  };
  const single = (value) => [[{}, value]];

  const { ready, stale } = readiness(state, channels, now, staleAfterMs);
  metric('pm2_monitor_up', 'gauge', '1 if the PM2 monitor is running.', single(1));
  metric('pm2_monitor_ready', 'gauge', '1 if polling is current and all channels are healthy.', single(Number(ready)));
  metric('pm2_monitor_stale', 'gauge', '1 if no successful check is within the configured age limit.', single(Number(stale)));
  metric('pm2_monitor_watching_restarts', 'gauge', 'Current number of apps being watched for stability.', single((state?.watchingRestarts ?? []).length));
  metric('pm2_monitor_last_check_timestamp_seconds', 'gauge', 'Epoch timestamp at the start of the last successful check.',
    state?.lastCycleAt ? single(Math.floor(Date.parse(state.lastCycleAt) / 1000)) : []);
  metric('pm2_monitor_last_check_success', 'gauge', '1 if the last check could read the PM2 process list, 0 if not.',
    typeof state?.lastCheckOk === 'boolean' ? single(Number(state.lastCheckOk)) : []);
  metric('pm2_monitor_open_alerts', 'gauge', 'Current number of open alert conditions.', single(alerts.length));

  const channelStats = Object.entries(channels);
  metric('pm2_monitor_notifications_total', 'counter', 'Attempts to send a notification, by channel and result.',
    channelStats.flatMap(([channel, { sent, failed }]) => [[{ channel, result: 'sent' }, sent], [{ channel, result: 'failed' }, failed]]));
  metric('pm2_monitor_notifications_pending', 'gauge', 'Notifications waiting to be sent to a channel again.',
    channelStats.map(([channel, { pending }]) => [{ channel }, pending]));

  // After a failed check, or before the first one, the newest snapshot is old.
  // Leaving its values out makes them absent in Prometheus instead of wrong.
  const processes = state?.lastCheckOk && !stale ? snapshot?.processes ?? [] : [];
  const perProcess = (items, value) => items.map((p) => [{ app: p.name, pm_id: p.pm_id }, value(p)]);
  const known = (field) => processes.filter((p) => typeof p[field] === 'number');

  metric('pm2_process_status', 'gauge', 'Process online status (1=online, 0=other).',
    processes.map((p) => [{ app: p.name, pm_id: p.pm_id, status: p.status }, p.status === 'online' ? 1 : 0]));
  metric('pm2_process_cpu_percent', 'gauge', 'Process CPU usage percent.', perProcess(known('cpu'), (p) => p.cpu));
  metric('pm2_process_memory_bytes', 'gauge', 'Process memory usage in bytes.', perProcess(known('memory'), (p) => Math.round(p.memory * 1024 * 1024)));
  metric('pm2_process_restarts_total', 'counter', 'Process restart count.', perProcess(processes, (p) => p.restarts || 0));
  metric('pm2_process_uptime_seconds', 'gauge', 'Process uptime in seconds.',
    perProcess(processes.filter((p) => p.uptimeStartedAt && p.status === 'online'), (p) => Math.max(0, Math.floor((now - p.uptimeStartedAt) / 1000))));

  return `${lines.join('\n')}\n`;
}

function escapeProm(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function sendJson(res, statusCode, body) {
  send(res, statusCode, JSON.stringify(body), 'application/json; charset=utf-8');
}

function send(res, statusCode, text, contentType, headers = {}) {
  res.writeHead(statusCode, {
    ...headers,
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(res.req.method === 'HEAD' ? undefined : text);
}
