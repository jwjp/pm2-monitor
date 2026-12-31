/**
 * PM2 Monitor
 *
 * Watches PM2 processes and sends alerts for restarts, abnormal status
 * and high CPU or memory usage, plus a follow-up when each problem clears.
 * It can also serve the recent status history as JSON.
 *
 * Usage:
 *   node pm2-monitor.js              run on the configured schedule
 *   node pm2-monitor.js --once       run one check and exit
 *   node pm2-monitor.js --dry-run    log alerts instead of sending them to Slack
 *   node pm2-monitor.js mute <app|all> <10m|2h|1d>, unmute <app|all>, mutes
 *                                    silence apps in the running monitor, e.g. for a deploy
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import cron from 'node-cron';
import { loadConfig, isLoopbackHost, isValidTimezone } from './src/config.js';
import { listPm2Processes, shareInFlight } from './src/pm2.js';
import { createWindowsUsageReader } from './src/usage.js';
import { createNotifier, formatTime } from './src/notifier.js';
import { createHistory } from './src/history.js';
import { createMonitorState } from './src/state.js';
import { createMonitor, formatDuration } from './src/monitor.js';
import { createStatusServer } from './src/server.js';
import { createHeartbeat } from './src/heartbeat.js';
import { readLogTail } from './src/logs.js';
import { checkHttp, readDisk, createFleetReader } from './src/probes.js';
import { MUTE_COMMANDS, createMuteStore, runMuteCommand } from './src/mutes.js';
import { cli, demoList } from './src/cli.js';
import { createPlatform } from './src/platform.js';
import { lockMonitor, openArchive } from './src/storage.js';

// Load .env next to this script, so it works whatever the working directory is.
// Relative paths in settings (STATUS_LOG_FILE) are resolved the same way.
const originalEnv = { ...process.env };
const projectDir = path.resolve(process.env.PM2_MONITOR_DIR || path.dirname(fileURLToPath(import.meta.url)));
dotenv.config({ path: path.join(projectDir, '.env'), quiet: true });

async function main() {
  const args = process.argv.slice(2);
  const demo = args[0] === 'demo';
  const { config, errors, warnings } = loadConfig(demo ? {
    DRY_RUN: 'true', PORT: process.env.PORT || '3031', CRON_SCHEDULE: '*/5 * * * * *',
    HOST: originalEnv.HOST || '127.0.0.1', STATUS_TOKEN: originalEnv.STATUS_TOKEN,
    PLATFORM: '{"slo":{"gateway":99.9,"billing":99.5},"public":{"gateway":"API","billing":"Payments"}}', REPORTS: 'daily,weekly',
  } : process.env, args);
  if (await cli(args, config, errors, projectDir)) return;
  if (args[0] && !demo && !args[0].startsWith('-') && !MUTE_COMMANDS.includes(args[0])) throw new Error('Unknown command');

  // Before the configuration check: muting needs no webhook, only the file.
  const muteStore = createMuteStore({ file: path.resolve(projectDir, config.muteFile) });
  if (MUTE_COMMANDS.includes(args[0])) {
    const timezone = isValidTimezone(config.timezone) ? config.timezone : undefined;
    process.exitCode = await runMuteCommand(args, { store: muteStore, formatTime: (date) => formatTime(date, timezone) });
    return;
  }

  if (errors.length > 0) {
    console.error('Invalid configuration:');
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }

  for (const warning of warnings) console.warn(`[Warn] ${warning}`);
  printSummary(config);

  // A one-off run serves no status endpoint, and writing the shared history
  // or state file would race with a monitor already running under PM2. A dry run
  // delivers nothing, so saving its alerts as sent would silence the real ones.
  const persist = !config.runOnce && !config.dryRun;
  if (persist) process.once('exit', await lockMonitor(path.resolve(projectDir, config.state.file) + '.lock'));
  const archive = persist && config.platform.sqlite
    ? await openArchive(path.resolve(projectDir, config.platform.sqlite), config.platform.retentionDays) : null;
  const history = (config.web.enabled || config.anomalySigma || archive) && !config.runOnce
    ? createHistory({ archive, file: !archive && persist && config.web.enabled ? path.resolve(projectDir, config.web.historyFile) : null, maxEntries: config.web.maxHistory, saveIntervalMs: config.web.saveIntervalMs })
    : null;
  await history?.load();
  const monitorState = persist
    ? createMonitorState({ file: path.resolve(projectDir, config.state.file), saveIntervalMs: config.state.saveIntervalMs })
    : null;

  const usageReader = process.platform === 'win32' && config.windowsUsageFallback ? createWindowsUsageReader() : null;

  const platform = await createPlatform({ config, dir: projectDir, persist, originalEnv, send: alert => monitor.notify(alert) });
  const monitor = createMonitor({
    platform,
    config,
    checkHttp,
    readDisk,
    listProcesses: demo ? async () => demoList() : shareInFlight(() => listPm2Processes(config, { usageReader })),
    mutes: demo ? null : muteStore,
    notifier: createNotifier({
      channels: config.channels,
      language: config.platform.language,
      archive: archive?.archive,
      dryRun: config.dryRun,
      timezone: config.timezone,
    }),
    history,
    state: monitorState,
    // A one-off or dry run must not tell the heartbeat service that the scheduled monitor is alive.
    heartbeat: config.heartbeat.url && !config.dryRun && !config.runOnce
      ? createHeartbeat({ url: config.heartbeat.url, timeoutMs: config.heartbeat.timeoutMs })
      : null,
    readLog: readLogTail,
  });

  if (config.runOnce) {
    const result = await monitor.runCycle();
    await monitor.stop();
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  let task = null;
  const getState = () => ({ ...monitor.getState(), nextCheckAt: task?.getNextRun()?.toISOString() ?? null });
  const server = config.web.enabled ? startServer(config, history, {
    getState, getAlerts: monitor.getAlerts, getOperations: () => ({ ...monitor.getOperations(), ...platform.view() }),
    platform, archive,
  }) : null;

  // Before the first check, so a stop during it also ends cleanly. PM2's
  // 'shutdown' message would otherwise be lost, and PM2 would wait for kill_timeout.
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Info] Received ${signal}. Shutting down.`);
    await task?.stop();
    // Save first. monitor.stop() waits for restart watches, and a watch blocked
    // in `pm2 jlist` can outlast PM2's kill_timeout. History is not rewritten
    // on every check, so this is the copy that has to land. Stop also force-saves
    // monitor state before that wait, then again after the watches settle.
    await history?.flush({ force: true });
    await monitor.stop();
    // Idle keep-alive connections would otherwise hold close() open until PM2 kills the process.
    await new Promise((resolve) => {
      if (!server) return resolve();
      server.close(resolve);
      server.closeAllConnections();
    });
    await history?.flush({ force: true });
    archive?.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  // Windows cannot deliver SIGINT to a process; with `shutdown_with_message`
  // (ecosystem.config.cjs) PM2 sends this message instead.
  process.on('message', (message) => {
    if (message === 'shutdown') shutdown('shutdown message');
  });
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // With no state file this only records restart counts. A saved file continues
  // open alerts and reports restarts that happened while this process was down.
  const cycle=async()=>{const result=await monitor.runCycle();await platform.publish(result,monitor.getAlerts());server?.emit('snapshot');};
  await cycle();
  if (shuttingDown) return;
  const runScheduled = () => cycle().catch((error) => console.error(`[Error] Check failed: ${error.stack || error.message}`));
  task = cron.schedule(config.schedule, runScheduled, { timezone: config.timezone, name: 'pm2-monitor' });
  const next = task.getNextRun();
  console.log(`[Info] Next scheduled check: ${next ? next.toISOString() : 'none'}`);
}

function startServer(config, history, { getState, getAlerts, getOperations, platform, archive }) {
  const { host, port, token, allowedHosts } = config.web;
  const server = createStatusServer({
    host, token, allowedHosts, staleAfterMs: config.web.staleAfterMs, history, getState, getAlerts,
    getOperations, getFleet: createFleetReader(config.peers),
    platform,
    admin: config.web.admin, rate: config.platform.rate, archive, acknowledge: platform.acknowledge,
    publicStatus: Object.keys(config.platform.public ?? {}).length ? platform.publicStatus : null,
  });

  server.on('error', (error) => {
    console.error(`[Error] Status server failed: ${error.message}`);
  });
  server.listen(port, host, () => {
    const address = server.address();
    const shown = host.includes(':') ? `[${host}]` : host;
    console.log(`[Info] Status server: http://${shown}:${address.port}/ (dashboard, /status, /metrics)${token ? ' (token required)' : ''}`);
    if (!token && !isLoopbackHost(host)) {
      console.warn(`[Warn] HOST=${host} is not a loopback address, so /status answers 401 until STATUS_TOKEN is set.`);
    }
  });
  return server;
}

function printSummary(config) {
  console.log('Starting PM2 monitor.');
  console.log(`- Schedule: ${config.runOnce ? 'run once' : `${config.schedule} (${config.timezone})`}`);
  const channels = config.channels.map(({ name, route }) => {
    const filters = [route?.apps && `apps ${route.apps.join(', ')}`, route?.levels && `levels ${route.levels.join(', ')}`].filter(Boolean);
    return filters.length > 0 ? `${name} (${filters.join('; ')})` : name;
  });
  console.log(`- Channels: ${channels.join(', ') || 'none'}${config.dryRun ? ' (dry run, alerts are only logged)' : ''}`);
  if (config.businessHours) console.log(`- Business hours: ${process.env.BUSINESS_HOURS.trim()} (warnings outside them are sent as a summary)`);
  if (config.memoryGrowth.percent > 0) console.log(`- Memory growth: alert at +${config.memoryGrowth.percent}% over ${formatDuration(config.memoryGrowth.windowMs)}`);
  const overrides = [...config.appThresholds.keys()];
  console.log(`- Thresholds: CPU > ${config.thresholds.cpu}%, Memory > ${config.thresholds.memoryMb}MB for ${config.resourceAlertSamples} check(s)${overrides.length > 0 ? `; per app: ${overrides.join(', ')}` : ''}`);
  console.log(`- Monitor state: ${config.runOnce || config.dryRun ? 'not saved (dry or one-off run)' : config.state.file}`);
  console.log(`- Alert reminders: ${config.alertRepeatMs > 0 ? `every ${Math.round(config.alertRepeatMs / 60000)} min while a problem lasts` : 'off'}`);
  console.log(`- Excluded apps: ${config.excludedApps.join(', ') || 'none'}`);
  console.log(`- Ignored statuses: ${config.ignoreStatuses.join(', ') || 'none'}`);
  console.log(`- Error log in restart alerts: ${config.restartLogLines > 0 ? `last ${config.restartLogLines} line(s)` : 'off'}`);
  const heartbeatOn = config.heartbeat.url && !config.dryRun && !config.runOnce;
  console.log(`- Heartbeat: ${heartbeatOn ? new URL(config.heartbeat.url).origin : `off${config.heartbeat.url ? ' (dry or one-off run)' : ''}`}`);
  console.log(`- PM2 binary: ${config.pm2Bin}`);
  if (process.platform === 'win32') {
    console.log(`- CPU/memory fallback: ${config.windowsUsageFallback ? 'on (read from Windows when PM2 reports 0)' : 'off'}`);
  }
}

main().catch((error) => {
  console.error(`[Fatal] ${error.stack || error.message}`);
  process.exit(1);
});
