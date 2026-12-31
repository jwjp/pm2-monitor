function workspace() {
  const $ = (id) => document.getElementById(id);
  const auth = () => ({
    Authorization: 'Bearer ' + ($('token').value || sessionStorage.reader || localStorage.pm2_status_token || ''),
  });
  const show = (el, value) => {
    el.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  };
  const option = (text, value) => new Option(text, value);
  let settings,
    incidents = [],
    timer,
    validation;
  async function request(url, body) {
    const res = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: { ...auth(), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.status);
    return data;
  }
  function renderSettings(s) {
    settings = s;
    $('current').textContent = $('values').value = JSON.stringify(s.values, null, 2);
    $('versions').replaceChildren(
      option('Base .env', 0),
      ...s.entries.map((e) => option('#' + e.id + ' ' + e.actor + ' ' + e.action, e.id)),
    );
    $('channels').replaceChildren(...s.channels.map((c) => option(c, c)));
    show($('audit'), s.entries);
    show($('result'), s.persistent ? 'Saved on disk' : 'Session only · dry run');
  }
  function error(e) {
    show($('result'), e.message);
  }
  $('manage').onclick = async () => {
    try {
      renderSettings(await request('/admin/settings'));
    } catch (e) {
      error(e);
    }
  };
  async function change(action) {
    try {
      if (!settings) throw new Error('Load settings first');
      const input = {
        action,
        actor: $('actor').value,
        revision: settings.revision,
        id: +$('versions').value,
        channel: $('channels').value,
      };
      if (action === 'save' || action === 'validate') input.values = JSON.parse($('values').value);
      if (action === 'test' && !confirm('Send a test notification to ' + input.channel + '?')) return;
      const res = await request('/admin/settings', input);
      if (action === 'validate') show($('result'), 'Valid');
      else renderSettings(res);
    } catch (e) {
      error(e);
    }
  }
  $('values').oninput = () => {
    clearTimeout(validation);
    validation = setTimeout(() => change('validate'), 450);
  };
  for (const action of ['save', 'rollback', 'test']) $(action).onclick = () => change(action);
  function frame() {
    const r = incidents[+$('incident').value];
    if (!r) return;
    const rows = [...r.before, ...r.after];
    $('frame').max = Math.max(0, rows.length - 1);
    const row = rows[+$('frame').value];
    show(
      $('sample'),
      row
        ? new Date(row.at).toLocaleString() +
            ' · ' +
            (row.status ?? '') +
            ' · CPU ' +
            (row.cpu ?? '—') +
            '% · ' +
            (row.memory ?? '—') +
            ' MB · ' +
            (row.http ?? '—') +
            ' · ↻ ' +
            row.delta
        : 'No samples',
    );
  }
  $('frame').oninput = frame;
  $('incident').onchange = () => {
    clearInterval(timer);
    $('frame').value = 0;
    frame();
  };
  $('play').onclick = () => {
    clearInterval(timer);
    $('frame').value = 0;
    frame();
    timer = setInterval(() => {
      if (+$('frame').value >= +$('frame').max) return clearInterval(timer);
      $('frame').stepUp();
      frame();
    }, 950);
  };
  $('refresh').onclick = async () => {
    try {
      const [quality, ops, fleet] = await Promise.all([
        request('/quality' + ($('month').value ? '?month=' + $('month').value : '')),
        request('/operations'),
        request('/fleet'),
      ]);
      const tbody = $('rows');
      tbody.replaceChildren();
      for (const r of quality) {
        const tr = tbody.insertRow();
        for (const v of [
          r.app,
          r.target,
          r.monthly.uptime,
          r.monthly.checks,
          r.budget?.remaining,
          r.monthly.outages,
          r.monthly.critical,
          r.monthly.mttrMs,
          r.monthly.mtbfMs,
          r.reviewMB,
        ])
          tr.insertCell().textContent = v ?? '—';
        if (r.atRisk) tr.className = 'risk';
      }
      incidents = ops.incidents;
      $('incident').replaceChildren(
        ...incidents.map((e, i) => option(e.app + ' · ' + new Date(e.start).toLocaleString(), i)),
      );
      $('incident').onchange();
      show(
        $('insights'),
        quality.map((q) => ({ app: q.app, ...q.weekly, usage30d: q.recent })),
      );
      show($('hub'), fleet);
      show($('result'), 'Updated');
    } catch (e) {
      error(e);
    }
  };
  $('refresh').click();
}
export const workspacePage = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Service quality · PM2</title>
<style>
body{max-width:1240px;margin:3vh auto;padding:1rem;color:#deedf8;background:#09131e;font:15px/1.5 system-ui;color-scheme:dark}a,output{color:#70e6c1}
section{background:#122232;border:1px solid #264058;padding:18px;margin:20px 0;border-radius:14px;overflow:auto}
input,select,button,textarea{font:inherit;color:inherit;padding:9px;border:1px solid #33536d;border-radius:7px;background:#0d1a26;max-width:100%;box-sizing:border-box;margin:4px}
button{cursor:pointer;border-color:#57bda2}button:hover{background:#175148}table{width:100%;text-align:left;white-space:nowrap}th,td{padding:10px;border-bottom:1px solid #274055}
pre{overflow:auto;max-height:360px}textarea{width:100%;font-family:monospace}input[type=range]{width:100%}.risk{color:#ffac87}output{display:block}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr));gap:12px}.grid>*{min-width:0}h2{font-size:18px}
</style><a href="/console">← Operations</a><h1>Service quality · 서비스 품질</h1>
<input id="token" type="password" placeholder="Read / admin token" autocomplete="off"><input type="month" id="month"><button id="refresh">Refresh</button><output id="result"></output>
<section><h2>Monthly SLO · UTC</h2><table><thead><tr><th>App</th><th>Target %</th><th>Observed %</th><th>Checks</th><th>Budget left</th><th>Failures</th><th>Critical</th><th>MTTR ms</th><th>MTBF ms</th><th>Review MB</th></tr></thead><tbody id="rows"></tbody></table>
<details><summary>Weekly insights &amp; 30-day usage</summary><pre id="insights"></pre></details></section>
<section><h2>Incident playback · 장애 재생</h2><select id="incident"></select><button id="play">▶ Play</button><input type="range" id="frame" min="0" value="0"><output id="sample"></output></section>
<section><details><summary>Hub · server groups and incident history</summary><pre id="hub"></pre></details></section>
<section><h2>Admin · resource thresholds</h2><input id="actor" placeholder="Operator name"><button id="manage">Load with admin token</button>
<div class="grid"><div>Current<pre id="current"></pre></div><div>Proposed<textarea id="values" rows="11"></textarea></div></div>
<button id="save">Save</button><select id="versions"></select><button id="rollback">Restore revision</button><select id="channels"></select><button id="test">Send channel test</button>
<details><summary>Change history</summary><pre id="audit"></pre></details></section><script>(${workspace.toString()})();</script></html>`;
