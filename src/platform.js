import fs from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import { createIncidents } from './incidents.js';
import { createHostReader, infrastructure, restartInstance } from './host.js';
import { createJournal } from './storage.js';
import { loadConfig } from './config.js';
import { listPm2Processes } from './pm2.js';
import { readLogTail } from './logs.js';
import {checkDependencies} from './extensions.js';
import {createHub,pushAgent} from './federation.js';
import {createSettings} from './settings.js';
import {createMuteStore} from './mutes.js';
import {scheduled} from './incidents.js';

export async function createPlatform({ config, dir, persist, send, originalEnv }) {
  const o = config.platform;
  const hub=createHub(o.agents);
  const hubDisk=createJournal(path.resolve(dir,config.state.file)+'.hub',persist&&!!o.agents);
  hub.restore((await hubDisk.load())?.records);
  const settings=await createSettings(config,path.resolve(dir,config.state.file)+'.settings',persist,send);
  const mutes=createMuteStore({file:path.resolve(dir,config.muteFile)});
  const journal = createJournal(path.resolve(dir, config.state.file) + '.incidents', persist);
  const host = o.host || ['cpu','memory','swap','load','rss','lag'].some(k => o[k]) ? createHostReader() : null;
  let versions = {};
  let last = '';
  const file = path.join(dir, '.env');
  async function reload() {
    if (!o.reload) return;
    try {
      const text = await fs.readFile(file, 'utf8');
      if (last === text) return;
      last = text;
      const next = loadConfig({ ...dotenv.parse(text), ...originalEnv }, process.argv.slice(2));
      if (next.errors.length) throw new Error();
      for (const key of ['thresholds','appThresholds','resourceAlertSamples','resourceClearPercent','businessHours']) config[key] = next.config[key];
      for (const key of ['runbooks','maintenance','dependencies']) o[key] = next.config.platform[key];
      settings.rebase();
      console.log('[Info] Reloaded thresholds, business hours and maintenance rules.');
    } catch {
      console.warn('[Warn] Ignoring missing or invalid .env update.');
    }
  }
  const manager = createIncidents({
    config, now: Date.now, readLog: readLogTail, send, ...journal, reserve: journal.persist,
    version: app => Object.hasOwn(versions, app) ? versions[app] : null,
    restart: persist && o.repair?.length ? async p => {
      const group = (await listPm2Processes(config)).filter(item => item.name === p.name);
      const muted=await mutes.load();
      if(muted.has(p.name)||muted.has('*')||scheduled(o,p.name,Date.now(),config.timezone))throw new Error('Muted');
      if (group.length !== 1 || !p.pid || p.pid === process.pid || group[0].pid !== p.pid ||
        group[0].pm_id !== p.pm_id || group[0].status !== 'online') throw new Error('PM2 instance changed');
      await restartInstance(config.pm2Bin, p.pm_id);
    } : null,
  });
  await manager.init();
  return {
    ...manager, reload,settings,hub,
    async ingest(name,payload){
      if(!hub.ingest(name,payload))return false;
      await hubDisk.persist({schema:1,records:hub.save(),samples:[]});
      return true;
    },
    async publish(result,alerts){
      if(!o.agent||!persist||result.skipped)return;
      try{await pushAgent(o.agent,result.processes??[],manager.view().incidents,alerts.alerts.length,Date.now(),result.ok);}
      catch{console.warn('[Warn] Cannot deliver Agent snapshot to Hub.');}
    },
    async collect(checks) {
      try { versions = JSON.parse(await fs.readFile(path.resolve(dir, config.state.file) + '.versions', 'utf8')); }
      catch { versions = {}; }
      const stats = await host?.().catch(() => null);
      const [base,extra]=await Promise.all([infrastructure(o,stats,manager.previous(),checks,Date.now()),
        checkDependencies(o.checks,dir,manager.previous().dnsRecords)]);
      base.sample.dnsRecords=extra.dnsRecords;
      base.results.push(...extra.results);
      for(const row of hub.status())base.results.push({type:'infra',app:'pm2-monitor',path:'agent/'+row.name,ok:!row.lost,detail:row.name+(row.lost?' heartbeat overdue':' heartbeat current')});
      return base;
    },
  };
}
