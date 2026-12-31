import { setTimeout as delay } from 'node:timers/promises';
import { AlertTracker } from './alerts.js';
import { isWithinHours } from './hours.js';
import { ALL_APPS } from './mutes.js';
import { formatTime } from './notifier.js';
import { detectMemoryGrowth } from './trends.js';
import { anomalyLimits, inspectTargets, titles } from './checks.js';
import { createReports } from './reports.js';
import { scheduled } from './incidents.js';
import { redact } from './delivery.js';

const MONITOR_KEY = 'monitor::pm2';
// Slack cuts a section at 3000 characters; the log excerpt must leave room for the message.
const LOG_EXCERPT_MAX_CHARS = 1500;
const GROUP_MAX_CHARS = 2500;

/**
 * Creates the monitor. All side effects (PM2 access, notifications, history,
 * heartbeat, log reading, state persistence, time and sleeping) are injected
 * so the behavior can be tested without PM2 or Slack.
 */
export function createMonitor({
  config,
  listProcesses,
  checkHttp,
  readDisk,
  platform,
  notifier,
  history = null,
  heartbeat = null,
  readLog = null, // (file, lines) => Promise<string[]>, see src/logs.js
  mutes = null, // { load: () => Promise<Map<app, until>> }, see src/mutes.js
  state = null, // { load, save }, see src/state.js. Null skips persistence (one-off runs).
  logger = console,
  now = () => Date.now(),
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
}) {
  const alerts = new AlertTracker({ repeatMs: config.alertRepeatMs });
  const reports = createReports(config.runOnce ? [] : config.reports, config.timezone);
  const timeline = [];
  let checks = [];
  const targetKeys = new Map();
  const required = new Set(config.requiredApps);

  function recordEvent(app, title, level, outcome) {
    timeline.unshift({ at: new Date(now()).toISOString(), app, title, level, outcome });
    if (timeline.length > 200) timeline.pop();
  }
  const restartBaseline = new Map(); // instance key -> restart count at the last check
  const breaches = new Map(); // condition key -> consecutive threshold breaches
  // A sustained spike must not redefine its own recovery threshold.
  const anomalyBaselines = new Map();
  const watches = new Map(); // app name -> running restart watch
  const incidents = new Map(); // app name -> { notifiedAt, restarts }
  let knownApps = new Map(); // app name -> instance count at the last check
  const removedApps = new Map(); // app name -> instance count, while "App Removed" is undelivered
  const ignored = new Set(config.ignoreStatuses);
  // Healthy for watches and recoveries: online, or in a status the user chose to ignore.
  const isHealthy = (p) => p.status === 'online' || ignored.has(p.status);
  const controller = new AbortController();
  let running = false;
  let lastCycleAt = null;
  let lastCheckOk = null; // null until the first check of this process has finished
  let stateRestored = false;
  let stateReady = false; // Restoring has finished; before that a save would erase the file.

  // Whether alerts since the last check reached a channel, and for how many
  // checks in a row none did. Used to pause the heartbeat.
  let delivery = { sent: false, failed: false };
  let undeliveredChecks = 0;
  let muted = new Map(); // app name or ALL_APPS -> end time

  // Alerts of severity `warning` raised outside business hours, by app and title.
  const held = new Map(); // -> { app, apps, title, message, count, firstAt }

  const isOffHours = () => config.businessHours !== null && !isWithinHours(config.businessHours, new Date(now()), config.timezone);

  /**
   * `severity` is that of the problem, also for the message that it is over
   * (`level` good). It decides about routes and off-hours delivery.
   */
  async function notify({ app, title, message, level, severity = level === 'warning' ? 'warning' : 'danger', apps = [app], only }) {
    message = redact(message);
    const guide = config.platform.runbooks?.[app];
    if (typeof guide === 'string') message += '\nRunbook: ' + guide;
    if (severity === 'warning' && isOffHours()) {
      const key = `${app}::${title}`;
      const entry = held.get(key) ?? { app, apps, title, count: 0, firstAt: now() };
      held.set(key, { ...entry, message: firstLine(message), count: entry.count + 1 });
      logger.log(`[Notify] Held until business hours: [${app}] ${title}`);
      recordEvent(app, title, level, 'held');
      return true; // It is in the summary, so it must not be raised again.
    }
    const sent = await notifier.send({ app, title, message, level, severity, apps, now: new Date(now()), ...(only ? { only } : {}) });
    delivery[sent ? 'sent' : 'failed'] = true;
    recordEvent(app, title, level, sent ? 'accepted' : 'failed');
    return sent;
  }

  function countUndelivered() {
    undeliveredChecks = delivery.failed && !delivery.sent ? undeliveredChecks + 1 : 0;
    delivery = { sent: false, failed: false };
  }

  async function sendOffHoursSummary() {
    if (held.size === 0 || isOffHours()) return;
    const entries = [...held.values()];
    const lines = entries.map(({ app, title, message, count, firstAt }) => {
      const times = count > 1 ? ` (${count} times)` : '';
      return `${formatTime(new Date(firstAt), config.timezone)} ${app}: ${title}${times}. ${message}`;
    });
    const sent = await notify({
      app: 'pm2-monitor',
      apps: entries.some((entry) => entry.apps === null) ? null : [...new Set(entries.flatMap((entry) => entry.apps))],
      title: 'Off-Hours Summary',
      message: `Outside business hours:\n${bulletList(lines)}`,
      level: 'warning',
    });
    if (sent) held.clear();
  }

  async function refreshMutes() {
    if (mutes) muted = await mutes.load();
  }

  const isMuted = (app) => Math.max(muted.get(app) ?? 0, muted.get(ALL_APPS) ?? 0) > now() ||
    scheduled(config.platform, app, now(), config.timezone);

  /**
   * Sends the alerts collected during one step of a check. A crashed host or
   * `pm2 restart all` raises the same alert for every app, so more than
   * `alertGroupThreshold` alerts with one title become one message.
   */
  async function sendBatch(batch) {
    const byTitle = Map.groupBy(batch, (item) => item.alert.title);
    for (const items of byTitle.values()) {
      const grouped = config.alertGroupThreshold > 0 && items.length > config.alertGroupThreshold;
      const groups = grouped ? [items] : items.map((item) => [item]);
      for (const group of groups) {
        const sent = await notify(grouped ? groupedAlert(group.map((item) => item.alert)) : group[0].alert);
        if (sent) for (const item of group) item.onSent();
      }
    }
  }

  function limitsFor(name) {
    const override = config.appThresholds.get(name);
    if (!override) return config.thresholds;
    return {
      cpu: override.cpu ?? config.thresholds.cpu,
      memoryMb: override.memoryMb ?? config.thresholds.memoryMb,
    };
  }

  function snapshot() {
    return {
      version: 1,
      timeline: timeline.slice(),
      reports: reports.save(),
      lastCycleAt,
      restartBaseline: Object.fromEntries(restartBaseline),
      breaches: Object.fromEntries(breaches),
      anomalyBaselines: Object.fromEntries(anomalyBaselines),
      alerts: alerts.exportState(),
      incidents: Object.fromEntries(incidents),
      knownApps: Object.fromEntries(knownApps),
      removedApps: Object.fromEntries(removedApps),
      // Alerts that reached one channel but not another, see src/notifier.js.
      outbox: notifier.exportPending?.() ?? {},
      held: [...held.values()],
    };
  }

  // A failed save must not fail the check. The store already logs IO errors.
  async function saveState({ force = false } = {}) {
    if (!state || !stateReady) return;
    try {
      await state.save(snapshot(), { force });
    } catch (error) {
      logger.error(`[Error] Failed to save monitor state: ${error.message}`);
    }
  }

  // Once per process. A missing or unreadable file leaves the fresh baseline,
  // which is the same as a monitor that has never run.
  async function restoreState() {
    if (stateRestored) return;
    stateRestored = true;
    if (!state) return;
    try {
      const saved = await state.load();
      if (!saved || saved.version !== 1) return;
      applySavedState(saved);
    } catch (error) {
      logger.error(`[Error] Failed to restore monitor state: ${error.message}`);
    } finally {
      stateReady = true;
    }
  }

  function applySavedState(saved) {
    alerts.importState(saved.alerts);
    for (const [key, value] of numberRecord(saved.anomalyBaselines)) {
      if (key.endsWith('-anomaly') && value > 0) anomalyBaselines.set(key, value);
    }
    reports.restore(saved.reports);
    if (Array.isArray(saved.timeline)) {
      for (const item of saved.timeline.slice(0, 200)) {
        if (!item || !['at', 'app', 'title', 'level', 'outcome'].every((k) => typeof item[k] === 'string')) continue;
        const { at, app, title, level, outcome } = item;
        timeline.push({ at, app, title, level, outcome });
      }
    }
    for (const [key, count] of numberRecord(saved.restartBaseline)) restartBaseline.set(key, count);
    for (const [key, count] of numberRecord(saved.breaches)) {
      if (count > 0) breaches.set(key, count);
    }
    if (saved.incidents && typeof saved.incidents === 'object' && !Array.isArray(saved.incidents)) {
      for (const [app, raw] of Object.entries(saved.incidents)) {
        const incident = normalizeIncident(raw);
        if (app && incident) incidents.set(app, incident);
      }
    }
    // An app excluded since the last run is missing from the list on purpose, not removed.
    const excluded = new Set(config.excludedApps);
    for (const [app, count] of numberRecord(saved.knownApps)) {
      if (!excluded.has(app)) knownApps.set(app, count);
    }
    for (const [app, count] of numberRecord(saved.removedApps)) {
      if (count > 0 && !excluded.has(app)) removedApps.set(app, count);
    }
    notifier.importPending?.(saved.outbox);
    for (const entry of Array.isArray(saved.held) ? saved.held : []) {
      const valid = entry && ['app', 'title', 'message'].every((field) => typeof entry[field] === 'string')
        && (entry.apps === null || Array.isArray(entry.apps)) && finiteNumber(entry.count) !== null && finiteNumber(entry.firstAt) !== null;
      if (valid) held.set(`${entry.app}::${entry.title}`, entry);
    }
    const cycleAt = finiteNumber(saved.lastCycleAt);
    if (cycleAt !== null) lastCycleAt = cycleAt;
    logger.log(`[Info] Restored monitor state: ${alerts.exportState().length} open alert(s), ${incidents.size} incident(s).`);
  }

  /** Evaluates one alert condition and adds the matching notification to `batch`. */
  function handleCondition(batch, key, isActive, signature, render) {
    const since = alerts.since(key);
    const action = alerts.evaluate(key, isActive, now(), signature);
    if (!action) return;

    batch.push({
      alert: render(action, alerts.since(key) ?? since),
      onSent: () => (action === 'resolve' ? alerts.markResolved(key) : alerts.markSent(key, now())),
    });
  }

  async function handleMonitorCondition(isActive, render) {
    if (isMuted(ALL_APPS)) return;
    const batch = [];
    handleCondition(batch, MONITOR_KEY, isActive, '', render);
    await sendBatch(batch);
  }

  // Cycles in progress, so stop() can let a check finish its sends and history.
  const cycles = new Set();
  let stopped = false;

  function runCycle() {
    if (stopped) return Promise.resolve({ ok: false, skipped: true });
    const cycle = runOneCycle();
    cycles.add(cycle);
    cycle.finally(() => cycles.delete(cycle)).catch(() => {});
    return cycle;
  }

  async function runOneCycle() {
    if (running) {
      logger.warn('[Monitor] The previous check is still running. Skipping this run.');
      return { ok: false, skipped: true };
    }

    running = true;
    const startedAt = now();
    try {
      await restoreState();
      await platform?.reload();
      await refreshMutes();
      await notifier.flushPending?.();
      await sendOffHoursSummary();
      let processes;
      try {
        processes = await listProcesses();
      } catch (error) {
        logger.error(`[Error] ${error.message}`);
        lastCheckOk = false;
        await handleMonitorCondition(true, (action, since) => ({
          app: 'pm2-monitor',
          apps: null,
          title: action === 'repeat' ? 'Monitoring Still Failing' : 'Monitoring Failed',
          message: `Could not read the PM2 process list${action === 'repeat' ? ` (failing for ${formatDuration(now() - since)})` : ''}.\n${error.message}`,
          level: 'danger',
        }));
        checks = [];
        reports.record(startedAt, null, false);
        platform?.interrupt();
        if (!isOffHours()) await reports.flush(notify,platform?.insights);
        countUndelivered();
        await saveState();
        return { ok: false, error };
      }

      await handleMonitorCondition(false, (_action, since) => ({
        app: 'pm2-monitor',
        apps: null,
        title: 'Monitoring Recovered',
        message: `The PM2 process list can be read again after ${formatDuration(now() - since)}.`,
        level: 'good',
      }));

      const restartedApps = await detectRestarts(processes, startedAt);
      await closeRecoveredIncidents(processes, restartedApps);
      await checkInstances(processes);
      await detectRemovedApps(processes);
      reports.record(startedAt, processes, processes.every(isHealthy) && !checks.some((c) => c.ok === false && !c.path?.startsWith('slo/')));
      if (!isOffHours()) await reports.flush(notify,platform?.insights);

      if (history) {
        history.add({ timestamp: new Date(startedAt).toISOString(), processes });
        await history.flush();
      }
      lastCycleAt = startedAt;
      lastCheckOk = true;
      // Before the heartbeat, so a crash while pinging still keeps this check.
      await saveState();
      countUndelivered();
      const pauseAfter = config.heartbeat.pauseAfterFailures;
      if (heartbeat && pauseAfter > 0 && undeliveredChecks >= pauseAfter) {
        logger.warn(`[Warn] Alerts reached no channel in ${undeliveredChecks} check(s) in a row. Skipping the heartbeat.`);
      } else {
        await heartbeat?.ping();
      }
      return { ok: true, processes };
    } finally {
      running = false;
    }
  }

  async function detectRestarts(processes, startedAt) {
    const restarted = new Map();
    const live = new Set();

    for (const proc of processes) {
      const key = instanceKey(proc);
      live.add(key);
      const previous = restartBaseline.get(key);
      restartBaseline.set(key, proc.restarts);

      // New instances only set a baseline; a lower count means PM2 was reset.
      if (previous === undefined || proc.restarts <= previous) continue;
      if (isMuted(proc.name)) {
        logger.log(`[Restart] '${proc.name}' restarted ${proc.restarts - previous} time(s) while muted.`);
        continue;
      }

      const entry = restarted.get(proc.name) ?? { count: 0, ids: [], procs: [] };
      entry.count += proc.restarts - previous;
      entry.ids.push(proc.pm_id);
      entry.procs.push(proc);
      restarted.set(proc.name, entry);
    }

    for (const key of restartBaseline.keys()) {
      if (!live.has(key)) restartBaseline.delete(key);
    }

    const batch = [];
    for (const [app, restart] of restarted) await handleRestart(batch, app, restart, startedAt);
    await sendBatch(batch);
    // Only now: a watch that finished before its alert was sent would drop the incident as unheard.
    startWatch(new Map([...restarted.keys()].map((app) => [
      app,
      new Map(processes.filter((p) => p.name === app).map((p) => [p.pm_id, p.restarts])),
    ])));

    return new Set(restarted.keys());
  }

  async function handleRestart(batch, app, { count, ids, procs }, detectedAt) {
    const incident = incidents.get(app) ?? newIncident();
    incidents.set(app, incident);
    incident.restarts += count;

    // A restart after the app was reported stable means it is crash-looping
    // slower than the watch can see. Say so once, then treat it as one incident.
    if (incident.stableSince !== null) {
      if (incident.recoveryAnnounced) {
        incident.relapseAfter = detectedAt - incident.stableSince;
        incident.recoveryAnnounced = false;
        incident.flapping = true;
      }
      incident.stableSince = null;
    }
    const relapse = incident.relapseAfter !== null;

    // While an incident is open, repeat the alert only after the reminder interval.
    const reminderDue = config.alertRepeatMs > 0 && detectedAt - incident.notifiedAt >= config.alertRepeatMs;
    const quiet = incident.notifiedAt !== null && !reminderDue && !relapse;

    if (quiet) {
      logger.log(`[Restart] '${app}' restarted ${count} more time(s). An alert for this incident was already sent.`);
    } else {
      const since = lastCycleAt ? ` since the last check at ${formatTime(new Date(lastCycleAt), config.timezone)}` : '';
      const total = incident.restarts > count ? `\n${incident.restarts} restart(s) since this incident started.` : '';
      const reminder = config.alertRepeatMs > 0 ? `, with a reminder every ${formatDuration(config.alertRepeatMs)}` : '';
      const message = relapse
        ? `'${app}' restarted again ${formatDuration(incident.relapseAfter)} after it was reported stable: ${count} restart(s) (instance ${ids.join(', ')})${since}.${total}\nFurther restarts are only logged${reminder}, until it stays up for ${formatDuration(config.incidentStableMs)}.`
        : `Detected ${count} restart(s) of '${app}' (instance ${ids.join(', ')})${since}.${total}\nWatching for up to ${watchSeconds()} seconds.`;
      batch.push({
        alert: { app, title: 'Process Restart Detected', message: message + await logExcerpt(procs), level: 'warning' },
        onSent() {
          incident.notifiedAt = detectedAt;
          incident.relapseAfter = null;
        },
      });
    }
  }

  /** Starts one watch for the apps that restarted in this check. `references`: app -> Map(pm_id -> restarts). */
  function startWatch(references) {
    for (const app of [...references.keys()]) {
      if (!watches.has(app)) continue;
      logger.log(`[Restart] A restart watch for '${app}' is already running.`);
      references.delete(app);
    }
    if (references.size === 0) return;

    const apps = [...references.keys()];
    const watch = watchRestarts(references)
      .catch((error) => logger.error(`[Error] Restart watch for '${apps.join("', '")}' failed: ${error.message}`))
      .finally(async () => {
        for (const app of apps) if (watches.get(app) === watch) watches.delete(app);
        await saveState();
      });
    for (const app of apps) watches.set(app, watch);
  }

  /**
   * Polls apps after a restart. An app counts as recovered when every instance is
   * online and none restarted again during the last interval; it fails when the
   * time limit is reached or an instance enters the terminal `errored` state.
   * Apps that restarted together are polled together, so their results arrive
   * in one batch and can be grouped. Each app leaves the watch with its result.
   */
  async function watchRestarts(references) {
    const { intervalMs, maxAttempts } = config.recheck;
    // `instances` is null until PM2 could be read once.
    const open = new Map([...references].map(([app, reference]) => [app, { reference, instances: null, extraRestarts: 0 }]));
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts && open.size > 0; attempt += 1) {
      try {
        await sleep(intervalMs, controller.signal);
      } catch {
        return; // The monitor is shutting down.
      }

      const progress = `Check ${attempt}/${maxAttempts} for '${[...open.keys()].join("', '")}'`;
      let processes = null;
      try {
        processes = await listProcesses();
        lastError = null;
      } catch (error) {
        lastError = error;
        logger.warn(`[Restart] ${progress} failed: ${error.message}`);
        if (attempt < maxAttempts) continue;
      }
      await refreshMutes();

      const batch = [];
      const finished = [];
      for (const [app, entry] of open) {
        let newRestarts = 0;
        if (processes) {
          entry.instances = processes.filter((p) => p.name === app);
          for (const p of entry.instances) {
            newRestarts += Math.max(0, p.restarts - (entry.reference.get(p.pm_id) ?? p.restarts));
            entry.reference.set(p.pm_id, p.restarts);
          }
          entry.extraRestarts += newRestarts;
          logger.log(`[Restart] Check ${attempt}/${maxAttempts} for '${app}': ${describeInstances(entry.instances)}`);
        }

        const { instances } = entry;
        const stable = processes !== null && instances.length > 0 && instances.every(isHealthy) && newRestarts === 0;
        const failed = !stable && (attempt === maxAttempts || instances?.some((p) => p.status === 'errored'));
        if (!stable && !failed) continue;

        finished.push(app);
        if (isMuted(app)) {
          // The incident stays open; the first check after the mute reports how the app is doing.
          logger.log(`[Restart] '${app}' was muted during its restart watch. Ending the watch.`);
        } else if (failed) {
          await handleFailed(batch, app, entry, lastError);
        } else if (online(instances).length > 0) {
          handleRecovered(batch, app, instances);
        } else {
          // Every instance is in an ignored status, e.g. stopped on purpose after the restart.
          logger.log(`[Restart] '${app}' is ${describeStatuses(instances)} (IGNORE_STATUSES). Ending the watch.`);
          incidents.delete(app);
        }
      }

      await sendBatch(batch);
      // Only after the send: a check running meanwhile must leave these apps to the watch.
      for (const app of finished) {
        open.delete(app);
        watches.delete(app);
      }
      // The check that started this watch has already saved. Persist the outcome too.
      if (finished.length > 0) await saveState();
    }
  }

  async function handleFailed(batch, app, { instances, extraRestarts }, lastError) {
    const details = [];
    if (instances === null) details.push('Its status could not be read.');
    else if (instances.length === 0) details.push('The app is no longer in the PM2 process list.');
    else details.push(`Current status:\n- ${instances.map((p) => `ID ${p.pm_id}: ${p.status}`).join('\n- ')}`);
    if (extraRestarts > 0) details.push(`It restarted ${extraRestarts} more time(s) while being watched.`);
    if (lastError) details.push(`Last error: ${lastError.message}`);

    logger.error(`[Restart] '${app}' did not become stable.`);
    const incident = incidents.get(app);
    if (incident && incident.notifiedAt !== null && incident.failureNotifiedAt === incident.notifiedAt) return;

    const failing = (instances ?? []).filter((p) => !isHealthy(p));
    batch.push({
      alert: {
        app,
        title: 'Restart Failed',
        message: `'${app}' did not become stable after the restart.\n${details.join('\n')}${await logExcerpt(failing.length > 0 ? failing : instances ?? [])}`,
        level: 'danger',
      },
      // Only a delivered failure suppresses later ones, so a failed send is retried.
      onSent() {
        if (incident) {
          incident.failureNotifiedAt = incident.notifiedAt;
          incident.failureSent = true;
        }
        // "Restart Failed" already lists each instance's status. Record it as the
        // status alert, so the next check does not send "Process Status Alert" for
        // the same state; reminders and a later status change still go out.
        for (const p of failing) alerts.adopt(`${instanceKey(p)}::status`, p.status, now());
        // "Restart Failed" already said the app left the process list; no "App Removed" follows.
        if (instances?.length === 0) knownApps.delete(app);
      },
    });
  }

  /**
   * Called when an app with an open incident looks healthy: by its watch, or by
   * a later check. The first time, the recovery is reported. The incident stays
   * open until the app has stayed up for `incidentStableMs`, so a restart soon
   * after is reported as a relapse instead of a new incident. An app that
   * relapsed is reported as recovered only once that period has passed.
   */
  function handleRecovered(batch, app, instances, title = 'Restart Successful') {
    const incident = incidents.get(app);
    if (!incident) return;
    if (incident.stableSince === null) {
      incident.stableSince = now();
      logger.log(`[Restart] '${app}' is stable again.`);
    }
    // Follow up whenever the channel heard about this incident, even if only the failure got through.
    if (incident.notifiedAt === null && !incident.failureSent) {
      incidents.delete(app);
      return;
    }

    // Whoever only takes `danger` alerts heard of this incident only if the restart failed.
    const severity = incident.failureSent ? 'danger' : 'warning';
    const stableFor = now() - incident.stableSince;
    const settled = stableFor >= config.incidentStableMs;
    if (incident.flapping) {
      if (!settled) return;
      const alert = {
        app,
        severity,
        title: 'App Recovered',
        message: `'${app}' has stayed up for ${formatDuration(stableFor)} after ${incident.restarts} restart(s): ${describeOnline(instances)}.\n(${usageSummary(online(instances))})`,
        level: 'good',
      };
      batch.push({ alert, onSent: () => closeIncident(app, instances) });
      return;
    }

    if (!incident.recoveryAnnounced) {
      const alert = {
        app,
        severity,
        title,
        message: `'${app}' is stable: ${describeOnline(instances)}.\n(${usageSummary(online(instances))})`,
        level: 'good',
      };
      // An undelivered recovery keeps the incident open; closeRecoveredIncidents retries it.
      batch.push({
        alert,
        onSent() {
          incident.recoveryAnnounced = true;
          if (settled) closeIncident(app, instances);
          else resolveStatusAlerts(instances);
        },
      });
      return;
    }
    if (settled) closeIncident(app, instances);
  }

  function closeIncident(app, instances) {
    incidents.delete(app);
    resolveStatusAlerts(instances);
  }

  // A recovery message already says every instance is online, so a separate
  // "Process Back Online" for the same instances would only repeat it.
  function resolveStatusAlerts(instances) {
    for (const p of instances) alerts.markResolved(`${instanceKey(p)}::status`);
  }

  /** Closes incidents whose watch failed but whose app has since become healthy. */
  async function closeRecoveredIncidents(processes, restartedApps) {
    const batch = [];
    for (const app of [...incidents.keys()]) {
      if (restartedApps.has(app) || watches.has(app) || isMuted(app)) continue;
      const instances = processes.filter((p) => p.name === app);
      if (!instances.every(isHealthy)) continue;
      // Gone, or only in ignored statuses: nothing is left to recover.
      if (online(instances).length === 0) incidents.delete(app);
      else handleRecovered(batch, app, instances, 'App Recovered');
    }
    await sendBatch(batch);
  }

  /**
   * Reports an app that was in the last check but is gone now: deleted, or PM2
   * came back with another process list. Instances that disappear while others
   * of the app remain (scaling down) are not reported. An app under a restart
   * watch is left to the watch, which reports it in "Restart Failed".
   */
  async function detectRemovedApps(processes) {
    const current = new Map();
    for (const p of processes) current.set(p.name, (current.get(p.name) ?? 0) + 1);

    const next = new Map(current);
    for (const [app, count] of knownApps) {
      if (current.has(app)) continue;
      // A muted app is kept as known, so it is reported if it is still gone after the mute.
      if (watches.has(app) || isMuted(app)) next.set(app, count);
      else removedApps.set(app, count);
    }
    knownApps = next;
    for (const app of required) removedApps.delete(app);
    for (const app of current.keys()) removedApps.delete(app);

    const batch = [];
    for (const [app, count] of removedApps) {
      if (isMuted(app)) continue;
      const alert = {
        app,
        title: 'App Removed',
        message: `'${app}' (${count} instance(s)) is no longer in the PM2 process list. It was deleted, or PM2 restarted without it (for example \`pm2 kill\` without \`pm2 resurrect\`). Its open alerts are closed.`,
        level: 'warning',
      };
      // Kept until delivered, unless the app comes back first.
      batch.push({ alert, onSent: () => removedApps.delete(app) });
    }
    await sendBatch(batch);
  }

  /** The end of an instance's error log as a code block for an alert; '' when off or unreadable. */
  async function logExcerpt(instances) {
    if (!readLog || config.restartLogLines === 0) return '';
    const proc = instances.find((p) => p.errLogPath);
    if (!proc) return '';

    let lines;
    try {
      lines = await readLog(proc.errLogPath, config.restartLogLines);
    } catch (error) {
      logger.warn(`[Warn] Could not read the error log of '${proc.name}' (${proc.errLogPath}): ${error.message}`);
      return '';
    }
    // Triple backticks inside the log would end the code block early.
    lines = lines.map((line) => line.replace(/```/g, "'''"));
    while (lines.length > 0 && lines.join('\n').length > LOG_EXCERPT_MAX_CHARS) lines = lines.slice(1);
    if (lines.length === 0) return '';
    return `\nLast ${lines.length} line(s) of the error log of instance ${proc.pm_id}:\n\`\`\`\n${lines.join('\n')}\n\`\`\``;
  }

  async function checkInstances(processes) {
    const live = new Set();
    const batch = [];
    const limitFor = config.anomalySigma && history ? anomalyLimits(history, config.anomalySigma) : null;
    const skip = (app) => watches.has(app) || isMuted(app);
    checks = await inspectTargets(config, processes, { checkHttp, readDisk, skip });
    if (platform) {
      try {
        const { results, sample } = await platform.collect(checks);
        checks.push(...results);
        await platform.observe(processes, checks, sample, isMuted, skip);
        for(const s of platform.quality()){
          if(s.target!==null)checks.push({app:s.app,type:'infra',path:'slo/'+s.app,ok:!s.atRisk,
            detail:s.app+' SLO '+s.target+'%, observed '+s.monthly.uptime+'%, remaining budget '+s.budget.remaining+' checks'});
        }
      } catch (error) {
        logger.error('[Error] Additional checks failed: ' + error.message);
      }
    }
    const failed = new Set(checks.filter(c => c.ok === false).map(c => c.app));
    for (const p of processes) if (!isHealthy(p)) failed.add(p.name);
    const affected = new Map();
    for (const [child, parent] of Object.entries(config.platform.dependencies ?? {})) {
      if (!failed.has(parent) || !failed.has(child) || skip(parent) || skip(child)) continue;
      affected.set(parent, [...(affected.get(parent) ?? []), child]);
    }
    targetKeys.clear();
    for (const { app, type, path, ok, detail } of checks) {
      const key = 'target::' + type + '::' + (path ?? app);
      targetKeys.set(key, { app, pm_id: null, type });
      if (ok === null || skip(app)) continue;
      const severity = type === 'disk' || type === 'infra' ? 'warning' : 'danger';
      if (type === 'http' && !ok && affected.get(config.platform.dependencies?.[app])?.includes(app)) continue;
      handleCondition(batch, key, !ok, '', (action, since) => ({
        app, ...(severity === 'warning' ? { apps: null } : {}),
        title: titles[type][action === 'resolve' ? 1 : 0],
        level: action === 'resolve' ? 'good' : severity, severity,
        message: detail + ongoing(action, since) + (affected.has(app) ? ' · affected: ' + affected.get(app).join(', ') : ''),
      }));
    }

    for (const proc of processes) {
      const key = instanceKey(proc);
      live.add(key);
      // Apps under a restart watch are reported by the watch instead. A muted
      // app keeps its alerts as they are until the mute ends.
      if (watches.has(proc.name) || isMuted(proc.name)) continue;

      const { name, pm_id: id, status, cpu, memory } = proc;
      logger.log(`[Check] ${name}(${id}): ${status}, CPU ${formatUsage(cpu, '%')}, Memory ${formatUsage(memory, 'MB')}`);

      const isOnline = status === 'online';
      handleCondition(batch, `${key}::status`, !isHealthy(proc), status, (action, since) => {
        if (action === 'resolve' && isOnline) {
          return { app: name, title: 'Process Back Online', message: `Instance \`${id}\` is online again after ${formatDuration(now() - since)}.`, level: 'good' };
        }
        if (action === 'resolve') {
          return { app: name, title: 'Process Status Cleared', message: `Instance \`${id}\` is now \`${status}\`, which IGNORE_STATUSES excludes from alerts.`, level: 'good' };
        }
        const related = affected.has(name) ? ' Affected: ' + affected.get(name).join(', ') : '';
        return { app: name, title: action === 'repeat' ? 'Process Still Down' : 'Process Status Alert', message: `Instance \`${id}\` has status \`${status}\`${ongoing(action, since)}.` + related, level: 'danger' };
      });

      if (!isOnline) continue;
      // Null means this check could not read usage. Leave the alert and the
      // consecutive-sample count alone; 0 would look like the process went idle.
      const limits = limitsFor(name);
      if (cpu !== null) {
        checkResource(batch, proc, `${key}::cpu`, { label: 'CPU', value: cpu, limit: limits.cpu, unit: '%' });
      }
      if (memory !== null) {
        checkResource(batch, proc, `${key}::memory`, { label: 'Memory', value: memory, limit: limits.memoryMb, unit: 'MB' });
      }
      if (history && config.memoryGrowth.percent > 0) checkMemoryGrowth(batch, proc, `${key}::growth`);
      if (limitFor) {
        for (const field of ['cpu', 'memory']) {
          const condition = key + '::' + field + '-anomaly';
          const limit = anomalyBaselines.get(condition) ?? limitFor(key, field);
          if (limit === null || !Number.isFinite(proc[field])) continue;
          checkResource(batch, proc, condition, {
            label: field === 'cpu' ? 'CPU' : 'Memory', value: proc[field],
            limit: Number(limit.toFixed(2)), unit: field === 'cpu' ? '%' : 'MB', anomaly: true,
          });
          if (breaches.has(condition)) anomalyBaselines.set(condition, limit);
          else anomalyBaselines.delete(condition);
        }
      }
    }
    await sendBatch(batch);

    const isLive = (conditionKey) => {
      if (conditionKey === MONITOR_KEY) return true;
      if (targetKeys.has(conditionKey)) return true;
      if (conditionKey.endsWith('-anomaly') && !config.anomalySigma) return false;
      return live.has(conditionKey.slice(0, conditionKey.lastIndexOf('::')));
    };
    alerts.prune(isLive);
    for (const key of anomalyBaselines.keys()) {
      if (!isLive(key)) anomalyBaselines.delete(key);
    }
    for (const key of breaches.keys()) {
      if (!isLive(key)) breaches.delete(key);
    }
  }

  function checkResource(batch, proc, key, { label, value, limit, unit, anomaly = false }) {
    const samples = config.resourceAlertSamples;
    const streak = breaches.get(key) ?? 0;
    const clearAt = Number((limit * (config.resourceClearPercent / 100)).toFixed(2));
    const breaching = value > (streak >= samples ? clearAt : limit);
    const count = breaching ? streak + 1 : 0;
    if (count > 0) breaches.set(key, count);
    else breaches.delete(key);

    const threshold = `threshold ${limit}${unit}${breaching && value <= limit ? `, clears at ${clearAt}${unit}` : ''}`;
    handleCondition(batch, key, count >= samples, '', (action, since) => (action === 'resolve'
      ? { app: proc.name, title: anomaly ? label + ' Anomaly Cleared' : `${label} Usage Back to Normal`, message: `Instance \`${proc.pm_id}\` ${label} usage is \`${value}${unit}\` (${threshold}).`, level: 'good', severity: 'warning' }
      : {
        app: proc.name,
        title: anomaly ? label + ' Anomaly' : `High ${label} Usage`,
        message: `Instance \`${proc.pm_id}\` ${label} usage is \`${value}${unit}\` (${threshold})${samples > 1 ? ` for ${samples} consecutive checks` : ''}${ongoing(action, since)}.`,
        level: 'warning',
      }));
  }

  function checkMemoryGrowth(batch, proc, key) {
    const { percent, windowMs } = config.memoryGrowth;
    const { trend, from, to } = detectMemoryGrowth(proc, history.list(), { percent, windowMs, now: now() });
    if (trend === null) return; // Not enough readings, or unclear: leave the alert as it is.
    handleCondition(batch, key, trend === 'growing', '', (action, since) => (action === 'resolve'
      ? {
        app: proc.name,
        title: 'Memory Growth Stopped',
        message: `Instance \`${proc.pm_id}\` memory is no longer rising (now \`${formatUsage(proc.memory, 'MB')}\`).`,
        level: 'good',
        severity: 'warning',
      }
      : {
        app: proc.name,
        title: 'Memory Keeps Growing',
        message: `Instance \`${proc.pm_id}\` memory rose steadily from \`${from}MB\` to \`${to}MB\` (+${Math.round(((to - from) / from) * 100)}%) in the last ${formatDuration(windowMs)}${ongoing(action, since)}. This can be a memory leak.`,
        level: 'warning',
      }));
  }

  function ongoing(action, since) {
    return action === 'repeat' ? `, ongoing for ${formatDuration(now() - since)}` : '';
  }

  function watchSeconds() {
    return Math.ceil((config.recheck.intervalMs * config.recheck.maxAttempts) / 1000);
  }

  return {
    runCycle,
    notify,
    getOperations: () => ({ checks, timeline, reports: reports.save() }),
    getState: () => ({
      lastCycleAt: lastCycleAt === null ? null : new Date(lastCycleAt).toISOString(),
      lastCheckOk,
      running,
      watchingRestarts: [...watches.keys()],
    }),
    /** Open problems for the status server. App names are included, so it needs authorization. */
    getAlerts: () => ({
      alerts: alerts.exportState().map(({ key, since, lastSentAt, signature }) => ({
        ...(targetKeys.get(key) ?? parseConditionKey(key)),
        detail: signature,
        since: new Date(since).toISOString(),
        delivered: lastSentAt !== null,
      })),
      incidents: [...incidents].map(([app, { restarts, stableSince }]) => ({
        app, restarts, stableSince: stableSince === null ? null : new Date(stableSince).toISOString(),
      })),
      muted: [...muted].filter(([, until]) => until > now()).map(([app, until]) => ({ app, until: new Date(until).toISOString() })),
      channels: notifier.getStats?.() ?? {},
    }),
    /** Waits for running restart watches to settle; used by tests. */
    idle: () => Promise.allSettled([...watches.values()]),
    /**
     * Lets a running check finish, then ends restart watches. Later checks are
     * skipped. State is saved before the wait: a watch blocked in `pm2 jlist`
     * can outlast PM2's kill_timeout, and the file is what the next process reads.
     */
    async stop() {
      stopped = true;
      await saveState({ force: true });
      controller.abort();
      await Promise.allSettled([...cycles]);
      await Promise.allSettled([...watches.values()]);
      await saveState({ force: true });
    },
  };
}

/** "<app>#<pm_id>::<type>" as fields. App names may contain "#" and "::". */
function parseConditionKey(key) {
  if (key === MONITOR_KEY) return { app: 'pm2-monitor', pm_id: null, type: 'pm2' };
  const target = /^target::(disk|required|http)::(.*)$/.exec(key);
  if (target) return { app: target[1] === 'disk' ? 'pm2-monitor' : target[2], pm_id: null, type: target[1] };
  const typeAt = key.lastIndexOf('::');
  const idAt = key.lastIndexOf('#', typeAt);
  return { app: key.slice(0, idAt), pm_id: Number(key.slice(idAt + 1, typeAt)), type: key.slice(typeAt + 2) };
}

/** One message for several alerts with the same title: the first line of each. */
function groupedAlert(items) {
  const apps = [...new Set(items.map((alert) => alert.app))];
  const { title, level } = items[0];
  // Whoever only takes `danger` must not miss one of these because of the others.
  const severity = items.some((alert) => (alert.severity ?? (alert.level === 'warning' ? 'warning' : 'danger')) === 'danger') ? 'danger' : 'warning';
  return {
    app: `${apps.length} app(s)`,
    apps: items.every((item) => item.apps === null) ? null : apps,
    title,
    message: `${items.length} alerts at once:\n${bulletList(items.map(({ app, message }) => `${app}: ${firstLine(message)}`))}`,
    level,
    severity,
  };
}

function firstLine(text) {
  return text.split('\n', 1)[0];
}

/** As many items as fit into one message, and how many were left out. */
function bulletList(items) {
  const lines = [];
  let length = 0;
  for (const item of items) {
    length += item.length + 3;
    if (length > GROUP_MAX_CHARS) break;
    lines.push(`- ${item}`);
  }
  const left = items.length - lines.length;
  return `${lines.join('\n')}${left > 0 ? `\n… and ${left} more.` : ''}`;
}

function newIncident() {
  return {
    notifiedAt: null, // when the last "Process Restart Detected" was delivered
    restarts: 0,
    failureNotifiedAt: null, // notifiedAt of the incident when "Restart Failed" was delivered
    failureSent: false,
    stableSince: null, // when the app was first seen healthy since its last restart
    recoveryAnnounced: false,
    flapping: false, // restarted again after it had been reported stable
    relapseAfter: null, // set while that relapse has not been delivered
  };
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function numberRecord(value) {
  const map = new Map();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return map;
  for (const [key, item] of Object.entries(value)) {
    const number = finiteNumber(item);
    if (key && number !== null) map.set(key, number);
  }
  return map;
}

/** Drops a hand-edited incident that is not the shape the watch expects. */
function normalizeIncident(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    notifiedAt: finiteNumber(value.notifiedAt),
    restarts: finiteNumber(value.restarts) ?? 0,
    failureNotifiedAt: finiteNumber(value.failureNotifiedAt),
    failureSent: value.failureSent === true,
    stableSince: finiteNumber(value.stableSince),
    recoveryAnnounced: value.recoveryAnnounced === true,
    flapping: value.flapping === true,
    relapseAfter: finiteNumber(value.relapseAfter),
  };
}

function formatUsage(value, unit) {
  return value === null ? 'unknown' : `${value}${unit}`;
}

function instanceKey(proc) {
  return `${proc.name}#${proc.pm_id}`;
}

function online(instances) {
  return instances.filter((p) => p.status === 'online');
}

function describeStatuses(instances) {
  return [...new Set(instances.map((p) => p.status))].join(', ');
}

function describeOnline(instances) {
  const up = online(instances).length;
  if (up === instances.length) return `all ${instances.length} instance(s) are online`;
  const others = instances.filter((p) => p.status !== 'online');
  return `${up} of ${instances.length} instance(s) are online, the others are ${describeStatuses(others)} (ignored)`;
}

function describeInstances(instances) {
  if (instances.length === 0) return 'not found';
  return instances.map((p) => `${p.pm_id}=${p.status}(restarts ${p.restarts})`).join(', ');
}

export function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  if (hours >= 24) return hours % 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h` : `${hours / 24}d`;
  const minutes = totalMinutes % 60;
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

// Unknown (null) samples are left out instead of counted as 0, and their number
// is shown, so a partly unreadable app does not look idle or small.
function usageSummary(instances) {
  const part = (label, values, total, unit) => {
    const known = values.filter((value) => value !== null);
    if (known.length === 0) return `${label}: unknown`;
    const missing = values.length - known.length;
    return `${label}: ${total(known)}${unit}${missing ? ` (${missing} unknown)` : ''}`;
  };
  return [
    part('CPU avg', instances.map((p) => p.cpu), average, '%'),
    part('Memory total', instances.map((p) => p.memory), sum, 'MB'),
  ].join(', ');
}

function sum(values) {
  return Number(values.reduce((total, value) => total + value, 0).toFixed(2));
}

function average(values) {
  return values.length === 0 ? 0 : Number((sum(values) / values.length).toFixed(2));
}
