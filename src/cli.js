import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { createNotifier } from './notifier.js';
import { writeJsonFile } from './json-file.js';
import { openArchive } from './storage.js';

export function demoList() {
  const t = Date.now();
  return ['gateway','worker','billing','catalog'].map((name, id) => ({
    name, pid: 5000 + id, pm_id: id, status: id === 2 ? 'errored' : 'online', restarts: id,
    cpu: Math.round(25 + 18 * Math.sin(t / 8000 + id)), memory: Math.round(140 + 25 * Math.cos(t / 12000 + id)),
    uptimeStartedAt: t - 2000000,
  }));
}

export async function cli(args, config, errors, dir) {
  const [cmd, app, tag] = args;
  if(cmd==='mcp'){
    const {mcp}=await import('./mcp.js');
    await mcp(config);
    return true;
  }
  const o = config.platform;
  const state = path.resolve(dir, config.state.file);
  if (cmd === 'init') {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ask = async text => process.stdin.isTTY && !args.includes('--yes') ? (await rl.question(text)).trim() : '';
      const names = await ask('Required apps (comma-separated, optional): ');
      const locale = await ask('Notification language (en/ko): ');
      const settings = JSON.stringify({ host: true, language: locale === 'ko' ? 'ko' : 'en' });
      await fs.writeFile(path.join(dir, '.env'), 'DRY_RUN=true\nCRON_SCHEDULE=* * * * *\nREQUIRED_APPS=' + names +
        '\nPLATFORM=\'' + settings + '\'\n# WEBHOOK_URL=\n', { flag: 'wx', mode: 0o600 });
      console.log('Created .env in dry-run mode. Set a channel and DRY_RUN=false for delivery.');
    } finally { rl.close(); }
    return true;
  }
  if (cmd === 'doctor' || cmd === 'validate') {
    if (cmd === 'doctor') {
      console.log('Node', process.version, 'Directory', dir);
      const candidates = path.isAbsolute(config.pm2Bin) ? [config.pm2Bin] :
        process.env.PATH.split(path.delimiter).map(d => path.join(d, config.pm2Bin));
      if (!(await Promise.all(candidates.map(p => fs.access(p).then(() => true, () => false)))).some(Boolean)) errors.push('PM2 binary missing from PATH.');
      if (o.sqlite) await import('node:sqlite').catch(() => errors.push('node:sqlite unavailable.'));
      await fs.access(dir, fs.constants.W_OK).catch(() => errors.push('Directory not writable.'));
    }
    console.log(errors.length ? errors.join('\n') : 'Configuration OK');
    process.exitCode = errors.length ? 1 : 0;
    return true;
  }
  if (cmd === 'deploy') {
    if (!app || !tag || !/^[\w./-]{1,100}$/.test(tag)) throw new Error('Usage: deploy APP VERSION');
    const file = state + '.versions';
    const data = JSON.parse(await fs.readFile(file,'utf8').catch(e => { if (e.code === 'ENOENT') return '{}'; throw e; }));
    await writeJsonFile(file, JSON.stringify({ ...data, [app]: tag }));
    return true;
  }
  if (cmd === 'status' || cmd === 'report') {
    const host = ['0.0.0.0','::'].includes(config.web.host) ? '127.0.0.1' : config.web.host;
    const url = 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + config.web.port;
    const res = await fetch(url + (cmd === 'report' ? '/operations' : '/overview'), {
      headers: config.web.token ? { Authorization: 'Bearer ' + config.web.token } : {}, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error('Status request failed: ' + res.status);
    console.log(JSON.stringify(await res.json(), null, 2));
    return true;
  }
  if (!['test-notification','migrate','failures','replay'].includes(cmd)) return false;
  if (errors.length) throw new Error(errors.join('\n'));
  const notifier = createNotifier({ channels: config.channels, dryRun: config.dryRun, timezone: config.timezone, language: o.language });
  if (cmd === 'test-notification') {
    for (const { name } of config.channels) {
      if (!await notifier.send({ app: 'pm2-monitor', title: 'Notification Test', level: 'warning', message: name, only: name })) process.exitCode = 1;
    }
    return true;
  }
  if (!o.sqlite) throw new Error('Set PLATFORM.sqlite first.');
  const db = await openArchive(path.resolve(dir, o.sqlite), o.retentionDays);
  try {
    if (cmd === 'migrate') db.migrate(JSON.parse(await fs.readFile(path.resolve(dir, config.web.historyFile), 'utf8')));
    if (cmd === 'failures') console.table(db.failures());
    if (cmd === 'replay' && (config.dryRun || !await db.replay(Number(app), notifier))) throw new Error('Replay failed or dry run.');
  } finally { db.close(); }
  return true;
}
