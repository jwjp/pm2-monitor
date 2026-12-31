/** The dashboard: one self-contained HTML page that reads the JSON endpoints. */
export const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>PM2 Monitor Dashboard</title>
  <style>
    :root {
      --bg: #0f172a;
      --card-bg: #1e293b;
      --card-border: #334155;
      --text: #f8fafc;
      --text-muted: #94a3b8;
      --primary: #38bdf8;
      --success: #22c55e;
      --warning: #f59e0b;
      --danger: #ef4444;
      --neutral: #64748b;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      padding: 24px;
      min-height: 100vh;
    }
    .container { max-width: 1200px; margin: 0 auto; }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 16px;
      margin-bottom: 24px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--card-border);
    }
    .title-group { display: flex; align-items: center; gap: 12px; }
    .title-group h1 { font-size: 1.5rem; font-weight: 700; letter-spacing: -0.025em; }
    .badge-live {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: rgba(34, 197, 94, 0.15);
      color: var(--success);
      padding: 4px 10px;
      border-radius: 9999px;
      font-size: 0.75rem;
      font-weight: 600;
      text-transform: uppercase;
    }
    .badge-live::before {
      content: "";
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--success);
      box-shadow: 0 0 8px var(--success);
    }
    .badge-live.warn { background: rgba(245, 158, 11, 0.15); color: var(--warning); }
    .badge-live.bad { background: rgba(239, 68, 68, 0.15); color: var(--danger); }
    .badge-live.warn::before { background: var(--warning); box-shadow: none; }
    .badge-live.bad::before { background: var(--danger); box-shadow: none; }
    .controls { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .btn {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      color: var(--text);
      padding: 8px 14px;
      border-radius: 6px;
      font-size: 0.875rem;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.2s;
    }
    .btn:hover { background: #273548; border-color: #475569; }
    .btn-primary { background: #0284c7; border-color: #0284c7; }
    .btn-primary:hover { background: #0369a1; }
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 16px;
      margin-bottom: 24px;
    }
    .stat-card {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      padding: 16px;
      border-radius: 8px;
    }
    .stat-label { font-size: 0.8125rem; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 4px; }
    .stat-value { font-size: 1.75rem; font-weight: 700; }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      border-radius: 8px;
      overflow: hidden;
      margin-bottom: 24px;
    }
    .card-header {
      padding: 14px 20px;
      border-bottom: 1px solid var(--card-border);
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-weight: 600;
    }
    table { width: 100%; border-collapse: collapse; text-align: left; font-size: 0.875rem; }
    th { padding: 12px 20px; background: rgba(0, 0, 0, 0.2); color: var(--text-muted); font-weight: 600; font-size: 0.75rem; text-transform: uppercase; }
    td { padding: 14px 20px; border-top: 1px solid var(--card-border); }
    tr:hover td { background: rgba(255, 255, 255, 0.02); }
    .status-badge {
      display: inline-block;
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 0.75rem;
      font-weight: 600;
      text-transform: capitalize;
    }
    .status-online { background: rgba(34, 197, 94, 0.2); color: #4ade80; }
    .status-errored { background: rgba(239, 68, 68, 0.2); color: #f87171; }
    .status-stopped { background: rgba(100, 116, 139, 0.2); color: #94a3b8; }
    .status-other { background: rgba(245, 158, 11, 0.2); color: #fbbf24; }
    .spark { display: block; width: 140px; height: 28px; margin-top: 6px; overflow: visible; }
    .spark path { fill: none; stroke: var(--primary); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    .spark .base { stroke: var(--card-border); stroke-width: 1; }
    .spark .cursor { stroke: var(--text-muted); stroke-width: 1; }
    #tip {
      position: fixed;
      z-index: 50;
      pointer-events: none;
      background: var(--bg);
      border: 1px solid var(--card-border);
      border-radius: 6px;
      padding: 4px 8px;
      font-size: 0.75rem;
    }
    select.btn { font-family: inherit; }
    .app-name { font-weight: 600; color: var(--text); }
    .app-id { color: var(--text-muted); font-size: 0.75rem; margin-left: 6px; }
    .token-modal {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.75);
      backdrop-filter: blur(4px);
      align-items: center;
      justify-content: center;
      z-index: 100;
    }
    .token-box {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      padding: 24px;
      border-radius: 8px;
      width: 100%;
      max-width: 400px;
    }
    .token-box h3 { margin-bottom: 12px; }
    .token-box input {
      width: 100%;
      padding: 10px 12px;
      background: #0f172a;
      border: 1px solid var(--card-border);
      border-radius: 6px;
      color: #fff;
      margin-bottom: 16px;
      font-size: 0.9375rem;
    }
    .token-actions { display: flex; justify-content: flex-end; gap: 8px; }
    #last-updated { font-size: 0.8125rem; color: var(--text-muted); }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div class="title-group">
        <h1>PM2 Monitor</h1>
        <span class="badge-live warn" id="badge">Connecting</span>
      </div>
      <div class="controls">
        <span id="last-updated">Updating...</span>
        <select class="btn" id="range" aria-label="Range of the trend lines">
          <option value="60">Last 60 checks</option>
          <option value="360">Last 360 checks</option>
          <option value="1440">Last 1440 checks</option>
        </select>
        <button class="btn" id="btn-refresh">Refresh</button>
        <a href="/console" class="btn">Analytics · 분석</a>
        <button class="btn" id="btn-token">Set Token</button>
      </div>
    </header>

    <div class="stats-grid">
      <div class="stat-card">
        <div class="stat-label">Total Processes</div>
        <div class="stat-value" id="stat-total">-</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Online</div>
        <div class="stat-value" style="color: var(--success);" id="stat-online">-</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Issues / Errors</div>
        <div class="stat-value" style="color: var(--danger);" id="stat-issues">-</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Restart Watches</div>
        <div class="stat-value" style="color: var(--warning);" id="stat-watches">-</div>
      </div>
    </div>

    <div id="fleet"></div>
    <div id="checks"></div>
    <div class="card" id="alerts-card" hidden>
      <div class="card-header"><span>Open problems</span></div>
      <div style="overflow-x: auto;">
        <table>
          <thead><tr><th>App</th><th>Problem</th><th>Since</th></tr></thead>
          <tbody id="alerts-tbody"></tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <span>Processes</span>
      </div>
      <div style="overflow-x: auto;">
        <table id="proc-table">
          <thead>
            <tr>
              <th>App</th>
              <th>Status</th>
              <th>Restarts</th>
              <th>CPU</th>
              <th>Memory</th>
              <th>PID</th>
              <th>Uptime</th>
            </tr>
          </thead>
          <tbody id="proc-tbody">
            <tr><td colspan="7" style="text-align: center; color: var(--text-muted);">Loading processes...</td></tr>
          </tbody>
        </table>
      </div>
    </div>
    <div id="reports" hidden></div>
    <div id="timeline" hidden></div>
  </div>

  <div id="tip" hidden></div>

  <div class="token-modal" id="token-modal">
    <div class="token-box">
      <h3>Bearer Token Required</h3>
      <p style="font-size: 0.875rem; color: var(--text-muted); margin-bottom: 14px;">
        This monitor requires an authentication token to access status information.
      </p>
      <input type="password" id="token-input" placeholder="Enter STATUS_TOKEN" aria-label="STATUS_TOKEN" />
      <div class="token-actions">
        <button class="btn" id="token-cancel">Cancel</button>
        <button class="btn btn-primary" id="token-save">Save Token</button>
      </div>
    </div>
  </div>

  <script>
    const tokenModal = document.getElementById('token-modal');
    const tokenInput = document.getElementById('token-input');
    let tokenDismissed = false;

    function getToken() { return localStorage.getItem('pm2_status_token') || ''; }
    function setToken(val) {
      if (val) localStorage.setItem('pm2_status_token', val);
      else localStorage.removeItem('pm2_status_token');
    }

    function getAuthHeaders() {
      const token = getToken();
      return token ? { 'Authorization': 'Bearer ' + token } : {};
    }

    async function loadData() {
      try {
        const [statusRes, healthRes, alertsRes, trendsRes] = await Promise.all([
          fetch('/status/latest', { headers: getAuthHeaders() }),
          fetch('/healthz', { headers: getAuthHeaders() }),
          fetch('/alerts', { headers: getAuthHeaders() }),
          fetch('/status/trends?limit=' + document.getElementById('range').value, { headers: getAuthHeaders() }),
        ]);

        if (statusRes.status === 401 || healthRes.status === 401) {
          setBadge('Token required', 'warn');
          if (!tokenDismissed) tokenModal.style.display = 'flex';
          return;
        }

        if (!statusRes.ok) throw new Error((await statusRes.json()).error);

        const snapshot = await statusRes.json();
        const health = await healthRes.json();

        updateStats(snapshot, health);
        updateBadge(health);
        updateAlerts(await alertsRes.json());
        updateTable(snapshot ? snapshot.processes : [], await trendsRes.json());
        loadOperations();
        document.getElementById('last-updated').textContent = 'Last successful check: ' + formatWhen(health.lastCycleAt) + (health.nextCheckAt ? ' · next: ' + formatWhen(health.nextCheckAt) : '');
      } catch (err) {
        setBadge('No data', 'bad');
        document.getElementById('last-updated').textContent = 'Fetch failed: ' + err.message;
      }
    }

    function renderPanel(id, title, headings, rows) {
      const panel = document.getElementById(id);
      panel.hidden = !rows.length;
      panel.className = 'card';
      const row = (cells, tag) => '<tr>' + cells.map(value => '<' + tag + '>' +
        escapeHtml(value) + '</' + tag + '>').join('') + '</tr>';
      panel.innerHTML = '<div class="card-header">' + escapeHtml(title) + '</div>' +
        '<div style="overflow:auto;max-height:320px"><table><thead>' + row(headings, 'th') +
        '</thead><tbody>' + rows.map(cells => row(cells, 'td')).join('') + '</tbody></table></div>';
    }

    async function loadOperations() {
      const options = { headers: getAuthHeaders() };
      try {
        const response = await fetch('/operations', options);
        if (!response.ok) throw new Error();
        const { timeline, reports, checks } = await response.json();
        renderPanel('checks', 'Last checks', ['Target', 'Type', 'Result', 'Details'],
          checks.map(c => [c.app, c.type, c.ok === null ? 'Skipped' : c.ok ? 'OK' : 'Failed', c.detail]));
        renderPanel('reports', 'Current reporting periods', ['Period', 'From', 'Checks', 'Healthy', 'Outage starts'],
          Object.entries(reports).filter(([, r]) => r.current).map(([period, { current: b }]) =>
            [period, b.start, b.checks, (100 * b.healthy / b.checks).toFixed(2) + '%', b.outages]));
        renderPanel('timeline', 'Alert and recovery timeline', ['Time', 'Target', 'Event', 'Outcome'],
          timeline.map(e => [formatWhen(e.at), e.app, e.title, e.outcome]));
      } catch {
        for (const id of ['checks', 'reports', 'timeline']) document.getElementById(id).hidden = true;
      }
      try {
        const response = await fetch('/fleet', options);
        if (!response.ok) throw new Error();
        const peers = await response.json();
        renderPanel('fleet', 'Remote monitors', ['Server', 'Monitor', 'Last online / total', 'Open items', 'Last successful check'],
          peers.map(p => [p.name, p.ready === null ? 'Unavailable' : p.ready ? 'Ready' : 'Degraded',
            p.ready === null ? '-' : p.online + ' / ' + p.total, p.problems ?? '-', formatWhen(p.lastCycleAt)]));
      } catch {
        renderPanel('fleet', 'Remote monitors', ['Status'], [['Could not load server summaries']]);
      }
    }

    function formatWhen(iso) {
      if (!iso) return 'none';
      const date = new Date(iso);
      return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString() : date.toLocaleString();
    }

    function setBadge(text, kind) {
      const badge = document.getElementById('badge');
      badge.textContent = text;
      badge.className = 'badge-live ' + kind;
    }

    // The table shows the last snapshot that could be read, which may be old.
    function updateBadge(health) {
      if (health.lastCheckOk === false) setBadge('PM2 unreadable · old data', 'bad');
      else if (health.lastCheckOk == null) setBadge('Waiting for first check', 'warn');
      else if (health.stale) setBadge('Check overdue · old data', 'bad');
      else if (!health.deliveryOk) setBadge('Alerts not delivered', 'bad');
      else if (!health.lastCycleAt || (health.stale === undefined && Date.now() - new Date(health.lastCycleAt) > 300000)) setBadge('Waiting for next check', 'warn');
      else setBadge('Live', '');
    }

    function updateAlerts(data) {
      const rows = [
        ...data.alerts.map(a => [a.app + (a.pm_id === null ? '' : ' #' + a.pm_id), (a.type === 'growth' ? 'memory growth' : a.type) + (a.detail ? ': ' + a.detail : '') + (a.delivered ? '' : ' (not delivered yet)'), formatWhen(a.since)]),
        ...data.incidents.map(i => [i.app, i.restarts + ' restart(s), ' + (i.stableSince ? 'up since ' + formatWhen(i.stableSince) : 'not stable yet'), '-']),
        ...data.muted.map(m => [m.app === '*' ? 'all apps' : m.app, 'muted until ' + formatWhen(m.until), '-']),
      ];
      document.getElementById('alerts-card').hidden = rows.length === 0;
      document.getElementById('alerts-tbody').innerHTML = rows
        .map(cells => '<tr>' + cells.map(cell => '<td>' + escapeHtml(cell) + '</td>').join('') + '</tr>').join('');
    }

    function updateStats(snapshot, health) {
      const procs = snapshot ? snapshot.processes || [] : [];
      document.getElementById('stat-total').textContent = procs.length;
      document.getElementById('stat-online').textContent = procs.filter(p => p.status === 'online').length;
      document.getElementById('stat-issues').textContent = procs.filter(p => p.status !== 'online').length;
      document.getElementById('stat-watches').textContent = (health.watchingRestarts || []).length;
    }

    function formatUptime(startedAt) {
      if (!startedAt) return '-';
      const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      if (sec < 60) return sec + 's';
      const min = Math.floor(sec / 60);
      if (min < 60) return min + 'm';
      const hrs = Math.floor(min / 60);
      if (hrs >= 24) return Math.floor(hrs / 24) + 'd ' + (hrs % 24) + 'h';
      return hrs + 'h ' + (min % 60) + 'm';
    }

    const tbody = document.getElementById('proc-tbody');
    const tip = document.getElementById('tip');
    const trends = new Map();
    let trendTimes = [];

    // A gap is left where a value could not be read. The axis starts at 0, and
    // CPU reaches at least to 100%, so an idle app does not look busy.
    function sparkline(key, field, label, unit, floor) {
      const entry = trends.get(key);
      const values = entry ? entry[field] : [];
      const known = values.filter(v => v !== null);
      if (known.length < 2) return '';
      const top = Math.max(floor, ...known);
      let path = '';
      values.forEach((v, i) => {
        if (v === null) return;
        const point = (i / (values.length - 1) * 140).toFixed(1) + ' ' + (27 - v / top * 26).toFixed(1);
        path += (i > 0 && values[i - 1] !== null ? 'L' : 'M') + point + (values[i + 1] == null ? 'h0.01' : '');
      });
      const text = label + ' trend: ' + Math.min(...known) + unit + ' to ' + Math.max(...known) + unit;
      return '<svg class="spark" viewBox="0 0 140 28" role="img" aria-label="' + text + '" data-key="' + escapeHtml(key) + '" data-field="' + field + '" data-unit="' + unit + '">' +
        '<rect width="140" height="28" fill="transparent"></rect><path class="base" d="M0 27.5H140"></path><path class="cursor" d=""></path><path d="' + path + '"></path></svg>';
    }

    function hideTip() {
      tip.hidden = true;
      document.querySelectorAll('.spark .cursor').forEach(cursor => cursor.setAttribute('d', ''));
    }

    tbody.addEventListener('mouseleave', hideTip);
    tbody.addEventListener('mousemove', (event) => {
      hideTip();
      const svg = event.target.closest('.spark');
      if (!svg) return;
      const values = trends.get(svg.dataset.key)[svg.dataset.field];
      const last = values.length - 1;
      const box = svg.getBoundingClientRect();
      const i = Math.min(last, Math.max(0, Math.round((event.clientX - box.left) / box.width * last)));
      const x = (i / last * 140).toFixed(1);
      svg.querySelector('.cursor').setAttribute('d', 'M' + x + ' 0V28');
      tip.textContent = (values[i] === null ? 'not read' : values[i] + svg.dataset.unit) + ' · ' + formatWhen(trendTimes[i]);
      tip.hidden = false;
      tip.style.left = Math.min(event.clientX + 12, innerWidth - tip.offsetWidth - 8) + 'px';
      tip.style.top = (box.top - tip.offsetHeight - 6) + 'px';
    });

    function updateTable(processes, data) {
      hideTip();
      trends.clear();
      trendTimes = data.timestamps;
      for (const entry of data.series) trends.set(entry.app + '#' + entry.pm_id, entry);
      if (!processes || processes.length === 0) {
        tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--text-muted);">No monitored processes found.</td></tr>';
        return;
      }

      tbody.innerHTML = processes.map(p => {
        let statusClass = 'status-other';
        if (p.status === 'online') statusClass = 'status-online';
        else if (p.status === 'errored') statusClass = 'status-errored';
        else if (p.status === 'stopped') statusClass = 'status-stopped';

        const key = p.name + '#' + p.pm_id;

        return \`<tr>
          <td><span class="app-name">\${escapeHtml(p.name)}</span><span class="app-id">#\${p.pm_id}</span></td>
          <td><span class="status-badge \${statusClass}">\${escapeHtml(p.status)}</span></td>
          <td>\${p.restarts > 0 ? '<strong style="color:var(--warning)">' + p.restarts + '</strong>' : '0'}</td>
          <td>
            \${p.cpu !== null ? p.cpu + '%' : 'unknown'}
            \${sparkline(key, 'cpu', 'CPU', '%', 100)}
          </td>
          <td>\${p.memory !== null ? p.memory + ' MB' : 'unknown'}\${sparkline(key, 'memory', 'Memory', ' MB', 1)}</td>
          <td style="color: var(--text-muted)">\${p.pid || '-'}</td>
          <td style="color: var(--text-muted)">\${p.status === 'online' ? formatUptime(p.uptimeStartedAt) : '-'}</td>
        </tr>\`;
      }).join('');
    }

    function escapeHtml(str) {
      return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    document.getElementById('btn-refresh').onclick = loadData;
    document.getElementById('range').onchange = loadData;
    document.getElementById('btn-token').onclick = () => {
      tokenInput.value = getToken();
      tokenModal.style.display = 'flex';
    };
    document.getElementById('token-cancel').onclick = () => { tokenDismissed = true; tokenModal.style.display = 'none'; };
    document.getElementById('token-save').onclick = () => {
      setToken(tokenInput.value.trim());
      tokenDismissed = false;
      tokenModal.style.display = 'none';
      loadData();
    };

    tokenInput.onkeydown = (event) => {
      if (event.key === 'Enter') document.getElementById('token-save').click();
    };

    // A tab in the background does not poll; it catches up when it is shown again.
    loadData();
    setInterval(() => { if (!document.hidden) loadData(); }, 10000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) loadData(); });
  </script>
</body>
</html>
`;
