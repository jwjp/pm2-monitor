const shell = (name, body, script) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${name} · PM2 Monitor</title>
<style>
:root{color-scheme:dark;--bg:#0b121c;--fg:#e1edf7;--card:#121f2e;--line:#273749;--muted:#9badc0;--mint:#60e3be;--red:#ff9c80}
.light{color-scheme:light;--bg:#eff4f7;--fg:#112e42;--card:white;--line:#cedbe6;--muted:#516b7a;--mint:#05745e;--red:#b73318}
*{box-sizing:border-box}body{margin:auto;padding:24px;max-width:1240px;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,sans-serif}
header,nav,.line{display:flex;flex-wrap:wrap;align-items:center;gap:10px}header{justify-content:space-between;margin:12px 0 24px}
h1,h2,p{margin:0}h1{font-size:25px;letter-spacing:-.8px}h2{font-size:16px;margin-bottom:14px}
small,th,label{color:var(--muted)}strong,a{color:var(--mint)}.bad{color:var(--red)}
article,section{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;min-width:0;margin:14px 0;overflow:auto}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}.grid>article{margin:0}
button,input,select{padding:9px 12px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:inherit;font:inherit;max-width:100%}
button,select,summary{cursor:pointer}button:hover,button:focus{border-color:var(--mint)}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;text-align:left}
td,th{padding:9px;border-bottom:1px solid var(--line);white-space:nowrap}td:first-child{font-weight:600}
svg{width:100%;height:150px;background:linear-gradient(var(--line) 1px,transparent 1px) 0 0/100% 25%}
pre{white-space:pre-wrap;overflow-wrap:anywhere}details{padding:10px 0;border-top:1px solid var(--line)}
.heat{display:grid;grid-template-columns:30px repeat(24,1fr);gap:3px;align-items:center;min-width:440px}.heat i{height:18px;border-radius:3px}
.pill{padding:6px 10px;background:var(--bg);border-radius:8px}.scroll{max-height:420px;overflow:auto}
@media(max-width:720px){.grid{grid-template-columns:1fr}body{padding:12px}section,article{padding:12px}h1{font-size:21px}}
</style></head><body>${body}<script>(${script.toString()})();</script></body></html>`;

function dashboard() {
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '—').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const ko = localStorage.lang === 'ko' || (!localStorage.lang && navigator.language.startsWith('ko'));
  const tr = (a,b) => ko ? b : a;
  document.documentElement.lang = tr('en','ko');
  document.body.classList.toggle('light', localStorage.theme === 'light');
  $('lang').onclick = () => { localStorage.lang = tr('ko','en'); location.reload(); };
  $('theme').onclick = () => { localStorage.theme = document.body.classList.toggle('light') ? 'light' : 'dark'; };
  $('token').onclick = () => {
    const value = prompt(tr('Read token','조회 토큰'));
    if (value !== null) { sessionStorage.reader = value; location.reload(); }
  };
  const auth = () => ({ Authorization: 'Bearer ' + (sessionStorage.reader || localStorage.pm2_status_token || '') });
  const get = async url => {
    const res = await fetch(url, { headers: auth() });
    if (!res.ok) throw new Error(url + ' · ' + res.status);
    return res.json();
  };
  const when = t => t ? new Date(t).toLocaleString() : '—';
  const table = (heads,rows) => '<table><thead><tr>' + heads.map(h => '<th>' + esc(h) + '</th>').join('') +
    '</tr></thead><tbody>' + rows.map(row => '<tr>' + row.map(v => '<td>' + esc(v) + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
  const labels = {
    heading: ['Operations','운영 분석'], token: ['Token','토큰'], theme: ['Theme','테마'], home: ['Overview','개요'],
    processes: ['Processes','프로세스'], incidents: ['Incidents','장애 기록'], fleet: ['Server comparison','서버 비교'],
    activity: ['Outages by local hour','시간대별 장애'], deployments: ['Deployment comparison','배포 전후 비교'],
    host: ['Host & monitor','서버 및 모니터'], audit: ['Action log','작업 이력'], rangeLabel: ['Checks','점검 수'],
    csv: ['Usage CSV','사용량 CSV'], eventCsv: ['Incidents CSV','장애 CSV'], all: ['All','전체'], down: ['Issues','장애'],
  };
  for (const [id, texts] of Object.entries(labels)) $(id).textContent = tr(...texts);
  $('search').placeholder = tr('Filter app','앱 이름 검색');
  let snapshots = [], ops = {}, peers = [], selected = '', busy = false;
  const key = p => p.name + '#' + p.pm_id;
  const matches = p => p.name.toLowerCase().includes($('search').value.toLowerCase()) &&
    (!$('state').value || (p.status === 'online') === ($('state').value === 'online'));
  const filtered = () => (snapshots[0]?.processes ?? []).filter(matches);
  const series = () => snapshots.slice().reverse().flatMap(s => s.processes.filter(p => key(p) === selected).map(p => ({ ...p, time:s.timestamp })));
  function plot(rows, field, unit) {
    const max = Math.max(1, ...rows.map(r => r[field] ?? 0));
    let draw = '', move = true;
    rows.forEach((r,i) => {
      if (r[field] == null) { move = true; return; }
      draw += (move ? 'M' : 'L') + (i * 600 / Math.max(1,rows.length-1)) + ' ' + (144 - 138 * r[field] / max);
      move = false;
    });
    return '<h2>' + esc(selected) + ' · ' + unit + ' · max ' + esc(max) + '</h2><svg viewBox="0 0 600 150" preserveAspectRatio="none"><path stroke="var(--mint)" stroke-width="2" fill="none" d="' + draw + '"/></svg>' +
      '<small>' + esc(when(rows[0]?.time)) + ' → ' + esc(when(rows.at(-1)?.time)) + '</small>';
  }
  function render() {
    const list = filtered();
    if (!list.some(p => key(p) === selected)) selected = list.length ? key(list[0]) : '';
    $('list').innerHTML = table(['App',tr('Status','상태'),'CPU %','MB',tr('Restarts','재시작')],list.map(p => [key(p),p.status,p.cpu,p.memory,p.restarts]));
    $('list').querySelectorAll('tbody tr').forEach((r,i) => {
      r.style.cursor = 'pointer';
      if (key(list[i]) === selected) r.style.color = 'var(--mint)';
      r.onclick = () => { selected = key(list[i]); render(); };
    });
    const rows = series();
    $('cpu').innerHTML = plot(rows,'cpu','CPU %');
    $('memory').innerHTML = plot(rows,'memory','MB');
    $('points').innerHTML = table([tr('Time','시각'),'CPU %','MB','↻'],rows.slice().reverse().map(r => [when(r.time),r.cpu,r.memory,r.restarts]));
    $('machines').innerHTML = table([tr('Server','서버'),tr('Ready','준비'),'Online',tr('Issues','장애'),'CPU %','MB'],
      peers.map(p => [p.name,p.ready,p.total == null ? '—' : p.online + '/' + p.total,p.problems,p.cpu,p.memory]));
    $('stats').innerHTML = Object.entries(ops.host ?? {}).map(([k,v]) => '<span class="pill">' + esc(k) + ' <strong>' + esc(k === 'boot' ? when(v) : v) + '</strong></span>').join('') || tr('Host sampling off','호스트 수집 꺼짐');
    const bins = new Array(168).fill(0);
    const open = new Set([...$('records').querySelectorAll('details[open]')].map(d => d.dataset.id));
    $('records').innerHTML = (ops.incidents ?? []).map((r,i) => {
      const d = new Date(r.start);
      bins[d.getDay()*24+d.getHours()]++;
      return '<details data-id="' + esc(r.id) + '"' + (open.has(r.id) ? ' open' : '') + '><summary>' + esc(r.app) + ' · ' +
        esc(when(r.start)) + ' · ' + esc(r.reason) + ' · ' + esc(r.end ? when(r.end) : r.owner || tr('Open','미해결')) +
        '</summary>' + (!r.end ? '<button data-i="' + i + '">' + tr('Assign & acknowledge','담당 지정 및 확인') + '</button>' : '') +
        '<pre>' + esc(JSON.stringify(r,null,2)) + '</pre></details>';
    }).join('') || tr('No incidents','장애 없음');
    $('records').querySelectorAll('button').forEach(b => b.onclick = async () => {
      const owner = prompt(tr('Owner','담당자'));
      if (!owner) return;
      const token = prompt(tr('Admin token','관리 토큰'));
      if (!token) return;
      const response = await fetch('/admin/ack',{ method:'POST',headers:{ Authorization:'Bearer ' + token },
        body:JSON.stringify({ id:ops.incidents[b.dataset.i].id,owner }) });
      if (!response.ok) alert('HTTP ' + response.status);
      refresh();
    });
    $('heat').innerHTML = bins.map((n,i) => (i%24 ? '' : '<small>' + tr(['Su','Mo','Tu','We','Th','Fr','Sa'][i/24],'일월화수목금토'[i/24]) + '</small>') +
      '<i title="' + i%24 + ':00 · ' + n + '" style="background:' + (n ? 'var(--red)' : 'var(--line)') + ';opacity:' +
      (n ? 0.4+0.6*n/Math.max(...bins) : 1) + '"></i>').join('');
    $('versions').innerHTML = table(['App',tr('Version','버전'),'CPU %','MB','HTTP ms','↻'],(ops.deployments ?? []).map(r =>
      [r.app,r.tag,...['cpu','memory','ms','restarts'].map(k => (r.before[k] ?? '—') + ' → ' + (r.summary?.[k] ?? '—'))]));
    $('actions').innerHTML = table([tr('Time','시각'),'App',tr('Action','작업')],(ops.audit ?? []).map(a => [when(a.at),a.app,a.action]));
  }
  function download(name, rows) {
    const csv = rows.map(row => row.map(value => {
      const s = String(value ?? '');
      return '"' + (/^\s*[=+@-]/.test(s) ? "'" : '') + s.replaceAll('"','""') + '"';
    }).join(',')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff',csv],{ type:'text/csv' }));
    a.download = name + '.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href),1000);
  }
  $('csv').onclick = () => download('usage',[['time','app','cpu','memory','restarts'],...series().map(r => [r.time,selected,r.cpu,r.memory,r.restarts])]);
  $('eventCsv').onclick = () => download('incidents',[['app','start','end','reason','owner'],...ops.incidents.map(r => [r.app,when(r.start),when(r.end),r.reason,r.owner])]);
  async function refresh() {
    if (busy) return;
    busy = true;
    try {
      const [data,events,health] = await Promise.all([get('/status?limit=' + $('range').value),get('/operations'),get('/healthz')]);
      snapshots = data;
      ops = events;
      $('live').textContent = (health.lastCheckOk && !health.stale ? tr('Live','실시간') : tr('Old data','이전 데이터')) + ' · ' + when(health.lastCycleAt);
      render();
      peers = await get('/fleet');
      render();
    } catch (e) { $('live').textContent = tr('Refresh failed ','조회 실패 ') + e.message; }
    finally { busy = false; }
  }
  $('search').oninput = render;
  $('state').onchange = render;
  $('range').onchange = refresh;
  async function stream() {
    try {
      const response = await fetch('/events',{ headers:auth() });
      if (!response.ok) throw new Error();
      for await (const bytes of response.body) {
        if (new TextDecoder().decode(bytes).includes('data:') && !document.hidden) refresh();
      }
    } catch { /* retry after a disconnect */ }
    setTimeout(stream, 15000);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  refresh();
  stream();
  setInterval(() => { if (!document.hidden) refresh(); },60000);
}

export const consolePage = shell('Operations', `
<header><div><small>PM2 MONITOR / 04</small><h1 id="heading"></h1><strong id="live"></strong></div>
<nav><a href="/" id="home"></a><a href="/workspace">SLO · 관리</a><button id="lang">EN / 한국어</button><button id="theme"></button><button id="token"></button></nav></header>
<section><h2 id="host"></h2><div id="stats" class="line"></div></section>
<section><h2 id="processes"></h2><nav><input id="search"><select id="state"><option id="all" value=""></option><option value="online">Online</option><option value="down" id="down"></option></select>
<label id="rangeLabel" for="range"></label><select id="range"><option>30</option><option selected>120</option><option>360</option><option>1440</option></select><button id="csv"></button></nav>
<div id="list" class="scroll"></div></section>
<div class="grid"><article id="cpu"></article><article id="memory"></article></div>
<details><summary>Samples / 상세 수치</summary><div id="points" class="scroll"></div></details>
<section><h2 id="fleet"></h2><div id="machines"></div></section>
<section><h2 id="activity"></h2><div id="heat" class="heat"></div><small>00:00 → 23:00</small></section>
<section><div class="line"><h2 id="incidents"></h2><button id="eventCsv"></button></div><div class="scroll" id="records"></div></section>
<section><h2 id="deployments"></h2><div id="versions"></div></section>
<section><h2 id="audit"></h2><div id="actions" class="scroll"></div></section>`, dashboard);

export const publicPage = shell('Service status', '<header><h1>Service status</h1><small>90 days · observed checks</small></header><main></main>', function status() {
  const main = document.querySelector('main');
  async function update() {
    try {
      const response = await fetch('/public.json');
      if (!response.ok) throw new Error();
      const services = await response.json();
      main.replaceChildren();
      for (const s of services) {
        const card = document.createElement('article');
        const line = (tag,text) => {
          const el = document.createElement(tag);
          el.textContent = text;
          card.append(el);
          return el;
        };
        line('h2',s.name);
        const total = s.history.reduce((n,d) => n + d.total,0);
        const ok = s.history.reduce((n,d) => n + d.ok,0);
        line('strong',s.status + ' · ' + (total ? (100*ok/total).toFixed(2)+'%' : 'No observations')).className = s.status === 'online' ? '' : 'bad';
        if (s.maintenance) line('p','Maintenance: ' + s.maintenance + ' (' + s.timezone + ')');
        for (const r of s.incidents) line('p',new Date(r.start).toLocaleString() + ' → ' + (r.end ? new Date(r.end).toLocaleString() : 'Open'));
        main.append(card);
      }
    } catch { main.textContent = 'Status unavailable'; }
  }
  update();
  setInterval(update,60000);
});
