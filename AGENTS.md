# AGENTS.md

Guidance for AI coding agents (and humans) working on this repository.
User-facing documentation lives in [README.md](README.md); this file covers how
the code works and how to change it safely.

## What this is

A Node.js (ESM, Node >= 22) service that runs under PM2, polls `pm2 jlist` on a
cron schedule, and sends Slack alerts for restarts, non-`online` status, and
high CPU/memory. It sends a follow-up when each problem clears, reports apps
that leave the process list, can attach the end of an app's error log to
restart alerts, pings an optional heartbeat URL, and can serve the status
history as JSON over HTTP.

Runtime dependencies include `axios`, `dotenv`, `node-cron`, `nodemailer` for
SMTP and `systeminformation` for host counters. Do not add
dependencies without a clear need; tests use Node's built-in `node:test`.

## Commands

```bash
npm install
npm test            # node --test, runs test/*.test.js (no PM2 or Slack needed)
npm run check       # syntax check of the entry point + tests
npm run dry-run     # one check against the local PM2; alerts are only logged
PM2_BIN=... npm run test:pm2   # the monitor under a real PM2, about 1.5 minutes
npm run once        # one check, alerts really sent to Slack
npm start           # pm2 start ecosystem.config.cjs
```

Run `npm test` after every change. All tests must pass before committing.
CI (`.github/workflows/test.yml`) runs `npm run check` on Linux and Windows
for every supported Node version, and `npm run test:pm2` with real PM2 versions.

## Layout

```text
pm2-monitor.js     entry point: loads .env, validates config, wires modules,
                   runs the first check, schedules the rest, handles SIGINT/SIGTERM
src/config.js      loadConfig(env, argv) -> { config, errors, warnings }; pure, no side effects
src/pm2.js         listPm2Processes(config, { usageReader }), parseJlist(stdout, excludedApps),
                   shareInFlight(fn) (watches that poll together share one PM2 run),
                   fillMissingUsage, decodeConsoleOutput (cmd.exe code page)
src/usage.js       createWindowsUsageReader({ run, now }): CPU/memory via Get-Process
src/logs.js        readLogTail(file, lines): end of a log file, reads only the last 64 KB
src/heartbeat.js   createHeartbeat({ url, timeoutMs }).ping() -> Promise<boolean>
src/monitor.js     createMonitor({...}): restart detection, restart watches,
                   status/resource conditions, incidents; the core logic
src/alerts.js      AlertTracker: per-condition state (fire / repeat / resolve)
src/checks.js      required app, HTTP and disk results plus robust anomaly limits
src/probes.js      injected HTTP and disk readers, cached peer summaries
src/reports.js     calendar aggregation and bounded pending reports
src/options.js     validation for PLATFORM JSON, never print raw options
src/platform.js    injects platform readers, journal, reload and recovery
src/service-levels.js observed UTC daily aggregates, budgets, weekly comparisons
src/mcp.js         read-only stdio tools using fixed local status endpoints
src/extensions.js  optional dependency checks, fixed queries and deadlines
src/federation.js  per-agent credentials, bounded incident summaries and liveness
src/settings.js    admin-only allowlist, revision and rollback handling
src/workspace.js   service-level dashboard, replay and settings
src/host.js        host counters, TLS/TCP, disk forecasts and PM2 restart adapter
src/incidents.js   incident samples, acknowledgments, escalation and recovery budgets
src/storage.js     SQLite archive, process lock and JSON recovery
src/delivery.js    redaction, localization and additional notification adapters
src/console.js     bilingual analytics and isolated public status view
src/cli.js         operator commands and offline demo
src/notifier.js    createNotifier({ channels }).send(alert) -> Promise<boolean>; routing,
                   per-channel retry queue, Slack, Discord and generic payloads
src/hours.js       parseBusinessHours, isWithinHours; pure
src/trends.js      buildTrends (series for the dashboard), detectMemoryGrowth,
                   canDetectGrowth (can history and schedule cover the window?); pure
src/json-file.js   writeJsonFile (atomic), createJsonSaver (serialized writes at most every
                   saveIntervalMs, retried after a failure); used by the next three
src/history.js     in-memory history (newest first), flush({ force }) on shutdown
src/state.js       createMonitorState({ file, saveIntervalMs, now }): alert and incident state
src/mutes.js       createMuteStore({ file }): load/mute/unmute; runMuteCommand() for the
                   command line; parseDuration
src/dashboard.js   DASHBOARD_HTML: self-contained HTML dashboard
src/server.js      createStatusServer({...}): /healthz, /status, /alerts, /metrics, /
                   and /dashboard
test/helpers.js    setup(): monitor with fake PM2 state, clock, sleep and notifier.
                   memoryState() stands in for the state file
test/entry.test.js starts pm2-monitor.js with a fake PM2 executable
integration/pm2.mjs runs the monitor under a real PM2 and checks what a webhook receives
test/*.test.js     monitor behavior, server, config/pm2/alerts/notifier units,
                   usage reader, history and monitor-state persistence, log tail
                   and heartbeat (operations.test.js)
```

## Design rules (keep these when changing code)

1. **Inject side effects.** `createMonitor` receives `listProcesses`, `notifier`,
   `history`, `heartbeat`, `readLog`, `state`, `mutes`, `now`, `sleep` and `logger`.
   Never call PM2, Slack, the file system, `Date.now()` or timers directly
   inside `src/monitor.js`; otherwise the tests cannot control them.
2. **One alert per problem.** Every condition goes through `AlertTracker` with a
   stable key: `"<app>#<pm_id>::status|cpu|memory|growth"` or `"monitor::pm2"`.
   - `fire` when a condition starts or its signature changes (e.g. status
     `stopping` -> `errored`),
   - `repeat` after `alertRepeatMs` while it lasts (0 disables reminders),
   - `resolve` when it clears, but only if the alert was actually delivered.
     The condition stays tracked until `markResolved`, so a failed resolve is
     retried; if the problem returns first, it continues as the same alert.
   Call `markSent` / `markResolved` only after a successful send, so failed
   deliveries are retried. The same applies to incidents: "Restart Failed" is
   marked as sent, and an incident closed, only after delivery.
   A signature change keeps `reported` from the earlier signature, so the end
   is announced even if the change itself was never delivered.
   Do not reintroduce a plain time-based throttle.
3. **Restarts are tracked per instance** (`<name>#<pm_id>`) and grouped per app.
   The first check with no saved state only sets the baseline. A lower restart
   count (e.g. after `pm2 reset`) resets the baseline without alerting. A
   saved baseline is compared on the next process start, so restarts during
   downtime are reported.
4. **Restart watches** (`watchRestarts`) cover all apps that restarted in one
   check, so their results can be grouped; each app leaves the watch with its
   own result. They poll every `recheck.intervalMs` up to
   `recheck.maxAttempts` times. Success requires every instance `online` *and*
   no new restarts since the previous poll. `errored` fails immediately. While
   a watch runs, `checkInstances` skips that app so it is not reported twice.
5. **Incidents** (`incidents` map) group a crash loop: after one "Restart
   Detected" and one "Restart Failed", later restarts are only logged until the
   app is stable ("Restart Successful" / "App Recovered") or the reminder
   interval passes. The recovery message is sent if any alert of the incident
   was delivered, and it resolves the instances' status alerts, so no separate
   "Process Back Online" follows. The incident stays open for
   `incidentStableMs` after the app is first seen healthy (`stableSince`). A
   restart in that time is a relapse: it is reported once ("restarted again …")
   even inside the reminder interval, marks the incident `flapping`, and
   "App Recovered" is then sent only after the app stays up for the full
   period. Without this, an app that crashes slower than the watch polls sends
   "Restart Detected" + "Restart Successful" at every check. A delivered
   "Restart Failed" also `adopt`s the status alerts of its non-online
   instances as already sent, so the next check does not repeat the same
   `errored` state as "Process Status Alert" (reminders still follow).
6. **Never throw out of a cycle.** `notifier.send` returns `false` instead of
   throwing, `history.flush` and `state.save` log instead of throwing, and
   `runCycle` turns PM2 failures into the `monitor::pm2` condition. `runCycle`
   skips itself if the previous run is still in progress.
7. **Config fails loudly.** Add new settings in `src/config.js` through the
   `string/number/boolean/list` helpers with explicit bounds; invalid values
   must become an entry in `errors`, not a silent fallback. A deprecated or
   ignored legacy value goes into `warnings`, which are printed at startup
   (see `THROTTLE_DURATION_MS`). Document every new
   variable in `README.md` (configuration table) and `.env.example`.
8. **Ignored statuses** (`IGNORE_STATUSES`) count as healthy (`isHealthy`):
   they raise no status alert, an open one resolves as "Process Status
   Cleared" (not "Back Online"), and they do not fail a restart watch. Recovery
   still needs at least one `online` instance; if every instance is in an
   ignored status, the watch and incident end without a message.
9. **Removed apps** (`detectRemovedApps`): an app name in the previous check
   but not in this one sends "App Removed" once, retried until delivered unless
   the app returns first. It is per app, not per instance, so scaling down is
   silent. An app under a restart watch is left to the watch; a delivered
   "Restart Failed" for an app that left the list suppresses "App Removed".
10. **Log excerpts and heartbeat are best effort.** `logExcerpt` returns `''`
    when `RESTART_LOG_LINES` is 0 or the log cannot be read (warning logged);
    the alert is sent anyway. `heartbeat.ping()` runs only after a check that
    read PM2, never throws, warns once per outage, and logs only the URL's
    origin because heartbeat URLs carry a token. Dry and one-off runs get no
    heartbeat, so a manual check cannot mask a dead scheduled monitor.
11. **HTTP server**: parse URLs against a fixed base (`http://localhost`), never
    the `Host` header (a malformed Host used to crash the process). `/status`,
    `/alerts` and `/metrics` need a Bearer token compared with `timingSafeEqual`, or a loopback bind
    address when no token is set. Without a token the `Host` header must also be a
    loopback name or in `STATUS_ALLOWED_HOSTS`, against DNS rebinding. Do not accept tokens in query strings. `/` and
    `/dashboard` serve a self-contained web dashboard.
12. **Monitor state** (`src/state.js`) is the alert machine, separate from the
    status history. It stores restart baselines, `AlertTracker` entries
    (including a resolve that has not been delivered), breach streaks,
    incidents, known apps and undelivered "App Removed" entries. Version is
    `1`; anything else is ignored with a warning and the check starts from a
    baseline. New fields are added without raising the version, so they must
    be optional on load. One-off runs pass `state: null` so they cannot race a
    live monitor, and dry runs do too: they would record alerts as sent that
    nobody received. Apps in `EXCLUDED_APPS` are dropped from the restored
    app list, so excluding one is not reported as "App Removed". An in-progress restart watch is not resumed after a process
    restart: the next check recovers the incident if the app is healthy, or
    reports status if it is not. Nothing is saved before the file was read, because
    a shutdown can arrive during the first check. Shutdown force-saves before it waits for
    watches, then again after they settle. `STATE_SAVE_INTERVAL_MS` defaults
    to 0 because the file is small and a missed save is a missed or repeated
    alert.
13. **Per-app thresholds** (`config.appThresholds`, from `APP_THRESHOLDS`)
    override cpu, memoryMb, or both for one app name. An omitted field keeps
    the global threshold. The alert text shows the threshold that was used.
14. **Multi-channel alerts**: `SLACK_`, `DISCORD_` and plain `WEBHOOK_URL`, each
    with optional `_<NAME>` variants, become `config.channels`. A channel's name
    (`Slack.ops`) keys its saved queue and its metrics, so do not rename it. `send` returns true once one channel has
    the alert; a channel that missed it gets it from its own queue, retried by
    `flushPending` at every check and saved as `outbox` in the monitor state.
    If no channel has it, nothing is queued and the monitor retries as in
    rule 2. Never retry through channels that already have the alert.
    An alert that matches no route counts as sent, or it would be retried forever.
15. **Batches.** Each step of a check collects its alerts (`batch.push({ alert,
    onSent })`) and `sendBatch` sends them, grouping more than
    `alertGroupThreshold` with one title. Change state only in `onSent`, which
    runs after delivery. Restart watches start after their batch was sent: a
    watch that finishes first would drop the incident as unheard.
16. **Mutes** are read from a file at every check and before a watch reports.
    A muted app is frozen, not resolved: restart baselines move on, but alerts,
    incidents and `knownApps` stay, so the first check after the mute reports
    what is still wrong. An unreadable file mutes nothing.
17. **Resource hysteresis**: an alert starts above the limit and clears at
    `resourceClearPercent` of it. Whether one is open is the breach streak
    (`breaches`), which is saved with the state.
18. **Stale data**: `lastCheckOk` is false after a failed check and null before
    the first one. `/metrics` leaves out process values then, and the dashboard
    says so. Share the optional `STATUS_STALE_AFTER_MS` age check across the
    dashboard, metrics and public `/readyz`. Channel failure also returns 503
    on `/readyz` but keeps fresh samples visible. Keep `/healthz` for liveness.
    Delivery problems show in `getStats()` (per channel) and
    `undeliveredChecks` (no channel at all), which can pause the heartbeat.
19. **Severity** is that of the problem (`danger` or `warning`), while `level` is
    the color of the message. Every `level: 'good'` alert must set the
    `severity` of the problem it ends, unless that is `danger` (the default):
    routes and business hours use it, so whoever heard of a problem also hears
    that it is over. `apps` lists the apps of a combined alert; `null` marks one
    about the monitor itself.
20. **Business hours**: `notify` holds `warning` alerts outside them and returns
    true, so the condition counts as reported. They are saved as `held` until
    the summary was delivered. One-off runs ignore business hours, because no
    later check could send the summary.

21. Required, HTTP and disk conditions use `target::<type>::<name or path>`.
    Keep them across instance pruning, skip HTTP on offline apps and never
    include URLs or peer credentials in alerts or state. A required name
    replaces App Removed. Anomaly limits stay fixed during a breach.
22. Persist optional calendar buckets, pending reports, anomaly baselines and
    the last 200 notification outcomes in version 1. Timeline entries omit
    bodies. Protect /operations, /fleet and /overview like /status. Peers
    request only /overview so a circular configuration cannot recurse.

23. Recovery is allowlisted and disabled for dry, demo and once. Persist a
    reservation before rechecking PM2 id and pid. Refuse scaled apps. Exercise
    real restarts only in isolated containers. Never expose app keys or logs
    on /public.json. Read-only tokens cannot acknowledge or assign incidents.
24. Release with npm run release:prepare -- patch (or minor/major), review
    changes, test, commit with the required trailer, then npm run release:bundle.
    Only attach the listed artifacts to a release of the tested revision.

25. Do not publish external service credentials or permit arbitrary MCP URLs
    or commands. Agent inputs never carry logs. Require distinct keys. Keep
    the administrator API restricted to validated limits and named test channels.
    UTC service quality excludes missed, skipped and muted observations. Recheck
    identity and mutes before repair and reset streaks on interrupted reads.
26. Run npm run lint, npm run typecheck, npm run format:check and npm run check.
    Test MCP against the official SDK dev dependency. Use the synthetic demo for
    screenshots. Release assets include a production dependency SBOM.

## Platform gotchas

- **Windows + PM2**: `pm2` is a `.cmd` shim, so `src/pm2.js` runs it as
  `cmd.exe /d /s /c ""<PM2_BIN>" jlist"` with `windowsVerbatimArguments`. The
  double quoting is deliberate; it keeps `PM2_BIN` paths with spaces working.
- **A hung `pm2 jlist` on Windows** has to be ended through the children of
  `cmd.exe`; the `timeout` option of `execFile` ends only `cmd.exe` and leaves
  PM2's `node` process behind at every check. Do not use `taskkill /T` for this:
  `jlist` may have started the PM2 daemon, which is in the same process tree.
- **Empty `pm2 jlist` output is an error**, not an empty list (PM2 prints `[]`
  for that). Treating it as a list would report every app as removed.
- **`pm2 jlist` may print notices** (`[PM2] In-memory PM2 is out-of-date`)
  before the JSON; `parseJlist` handles this. Keep a test for it.
- **CPU/memory are 0 on recent Windows 11** because PM2's `wmic`-based usage
  reading is unavailable. This is not a parsing bug; check the raw `jlist`.
  `fillMissingUsage` fills them from `src/usage.js` (PowerShell `Get-Process`)
  only for online processes with 0 memory, so hosts where PM2 works are
  untouched. CPU is the CPU-time delta between two readings of the same pid
  (percent of one core, like PM2), so the first reading has no CPU value and
  stays `null`. A failed or missing reading sets CPU and memory to `null`.
  Resource checks skip a null sample: it does not start or clear an alert, and
  it does not reset the consecutive-sample count. Pids are passed through an
  environment variable, never interpolated into the script. Reads are
  serialized, because a check and a restart watch can read at the same time.
- **Windows cannot deliver SIGINT** to the monitor, so `ecosystem.config.cjs`
  sets `shutdown_with_message` and `pm2-monitor.js` also shuts down on the
  `'shutdown'` IPC message. Shutdown force-saves history, then monitor state,
  before it waits for restart watches. A watch blocked in `pm2 jlist` can
  outlast `kill_timeout`. History is not rewritten on every check; monitor
  state is, unless `STATE_SAVE_INTERVAL_MS` says otherwise. A failed write
  clears its timestamp so the next flush retries inside the interval.
- **cmd.exe messages use the console code page** (e.g. CP949), not UTF-8;
  `decodeConsoleOutput` handles that for `jlist` errors.
- **dotenv does not override** variables already set in the process
  environment. That is why `ecosystem.config.cjs` must not set an `env` block
  for settings users configure in `.env`.
- `.env` is loaded relative to `pm2-monitor.js` (`import.meta.url`), not `cwd`.

## Testing

- Prefer behavior tests in `test/monitor.test.js` using `setup()` from
  `test/helpers.js`: set `t.state.processes`, call `t.monitor.runCycle()`,
  `await t.monitor.idle()` for restart watches, then assert on `t.titles()` /
  `t.sent`. `t.advance(ms)` moves the fake clock; `t.state.beforePoll` runs
  before each watch poll; `t.state.fail` makes PM2 fail; `deliver: false` /
  `t.state.deliver` simulates Slack failures. `t.state.logs[path] = [lines]`
  provides error logs (give the process an `errLogPath`), and `t.state.pings`
  counts heartbeats. Pass `monitorState: memoryState()` to continue a second
  `setup()` from the first monitor's saved alerts and baselines.
- `integration/pm2.mjs` covers the main flows with a **real PM2**. Run it after
  changing `src/pm2.js`, `src/usage.js`, restart watches or shutdown.
- To try something by hand **without touching the user's PM2**, install PM2 in a
  temporary directory and isolate its daemon with `PM2_HOME`. **On Windows this
  does not isolate anything**: PM2 always uses the pipe `\\.\pipe\rpc.sock`, so
  every command, `kill` included, reaches a daemon that is already running.
  Check that none is, or use Docker or WSL. Any PM2 command, even `--version`,
  can start a daemon:

  ```bash
  mkdir /tmp/pm2env && cd /tmp/pm2env && npm init -y && npm install pm2@6
  export PM2_HOME=/tmp/pm2env/home
  export PM2_BIN=/tmp/pm2env/node_modules/.bin/pm2      # pm2.cmd on Windows
  $PM2_BIN start some-app.js --name demo
  cd <repo> && npm run dry-run
  $PM2_BIN kill                                          # always clean up
  ```

  For restart flows, run `node pm2-monitor.js --dry-run` with a seconds-based
  schedule (`CRON_SCHEDULE='*/10 * * * * *'`, `RECHECK_INTERVAL_MS=2000`) and
  restart or crash an app while it runs.
- Never put a real Slack webhook in tests, fixtures or commits. Use `--dry-run`.

## Conventions

- Plain JavaScript ES modules, `node:` prefixes for built-ins, 2-space indent,
  single quotes, semicolons. Comments explain *why*, not *what*.
- Log lines use a bracketed tag: `[Check]`, `[Restart]`, `[Notify]`, `[Info]`,
  `[Warn]`, `[Error]`.
- Alert titles are user-visible and appear in tests and the README's alert
  table; change all three together.
- Keep README (users) and this file (contributors) in sync with behavior
  changes, including the "Upgrading" section for anything breaking.
- Commit messages: imperative subject line, a body explaining what and why.
  End every commit (including squash and merge commits) with a blank line and
  the exact trailer `Co-authored-by: Codex <codex@openai.com>`.
