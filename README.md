# PM2 Monitor

[Version 5 guide](V5.md) · [Documentation site](https://jiwon.io/pm2-monitor/) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

![PM2 Monitor analytics console using synthetic data](docs/console.png)

Run `pm2-monitor mcp` for the read-only stdio server. Visit `/workspace` to
review budgets and incident playback or manage resource limits. See the
[v5 guide](V5.md) for the Agent, Hub, dependency probes and examples.

[한국어](README.ko.md) · [Operations guide](PLATFORM.md) · [API](openapi.json) · [Releases](https://github.com/jwjp/pm2-monitor/releases)

Try `npm run demo` after installation. Open `http://127.0.0.1:3031/console`
for live analytics and `/public` for the synthetic service status page.
Demo mode uses generated processes and never contacts PM2 or sends alerts.

A small Node.js monitor for PM2-managed services. It checks process status,
restart counts, CPU and memory, sends Slack, Discord or webhook alerts when something needs
attention, and sends a follow-up when the problem clears.

## Features

- **Restart detection** per instance, with follow-up checks until the app is
  stable (all instances online and no further restarts) or the time limit is
  reached. An `errored` instance fails the check immediately.
- **One alert per problem.** Each problem is alerted once when it starts, then
  optionally as a reminder while it lasts (`ALERT_REPEAT_MS`), and once more
  when it is resolved. Crash loops do not flood the channel.
- **Multi-channel alerts.** Slack, Discord and generic JSON webhooks, several of
  each if needed, with routing by app and severity.
- **Business hours.** Check around the clock, but send only serious alerts at
  night and the rest as a summary in the morning.
- **Memory growth detection** (opt-in) for leaks that stay below the threshold.
- **Spike filtering.** CPU and memory alerts fire only after
  `RESOURCE_ALERT_SAMPLES` consecutive checks above the threshold. Individual
  apps can use a higher or lower limit (`APP_THRESHOLDS`).
- **State survives a restart of the monitor.** Open alerts, restart counts,
  incidents and an undelivered "App Removed" are written to `STATE_FILE`, so
  the next process continues them instead of starting over.
- **Strict configuration.** Invalid settings stop the monitor at startup with a
  message that names the variable, instead of falling back to a default without
  telling you.
- **Built-in Web Dashboard.** A clean, responsive, zero-dependency HTML dashboard
  served at `/` and `/dashboard` showing process statuses, open problems, and
  CPU and memory trends.
- **Prometheus Metrics.** Exports metrics in the Prometheus text format at `/metrics`
  for seamless integration with Grafana and Prometheus scrapers.
- **Error log excerpts** (opt-in, `RESTART_LOG_LINES`): restart alerts show the
  end of the app's PM2 error log, so the crash reason is visible in Slack/Discord.
- **Heartbeat** (`HEARTBEAT_URL`): an external service such as Healthchecks.io
  or an Uptime Kuma push monitor alerts you when the monitor itself stops.
- **Mute for deploys** (`npm run mute -- api 10m`): no alerts for planned work;
  what is still broken when the mute ends is reported.
- **Mass failures are one message.** More than `ALERT_GROUP_THRESHOLD` alerts of
  one kind in a check are combined.
- **Removed apps are reported**, and statuses you do not care about (for
  example `stopped` for apps stopped on purpose) can be ignored.
- **Dry-run mode** to try the monitor without sending real webhooks.
- Optional local JSON endpoint with status history (`/status`, `/status/latest`, `/healthz`).

## Requirements

- Node.js 22 or later
- PM2 installed and available on `PATH` (or set `PM2_BIN`)
- A Slack Incoming Webhook URL (not needed for dry runs)

## Quick start

```bash
git clone git@github.com:jwjp/pm2-monitor.git
cd pm2-monitor
npm install
cp .env.example .env        # then set SLACK_WEBHOOK_URL

npm run dry-run             # one check, alerts printed instead of sent
npm run once                # one check, alerts sent to Slack
npm start                   # run under PM2 on the schedule
```

`.env` is loaded from the project directory, so it is found no matter where
PM2 or your shell starts the script. Values already in the process environment
take precedence over `.env`, so avoid setting the same variables in
`ecosystem.config.cjs`.

## Commands

| Command | What it does |
| --- | --- |
| `npm start` | Start the monitor under PM2 (`ecosystem.config.cjs`). |
| `npm run once` | Run one check and exit (exit code 1 if PM2 could not be read). |
| `npm run dry-run` | Run one check and print alerts instead of sending them. |
| `npm run mute -- <app\|all> <10m\|2h\|1d>` | Silence an app in the running monitor (at most 7 days). See [Muting](#muting). |
| `npm run unmute -- <app\|all>` | End a mute early. `node pm2-monitor.js mutes` lists them. |
| `npm test` | Run the test suite (Node's built-in test runner). |
| `npm run check` | Syntax check plus tests. |
| `npm run logs` / `restart` / `stop` | PM2 shortcuts. |

The script also accepts `--once` and `--dry-run` directly:
`node pm2-monitor.js --dry-run` runs on the schedule while only logging alerts.

## Alerts

| Alert | When |
| --- | --- |
| Process Restart Detected | An instance's restart count went up since the last check. |
| Restart Successful / Restart Failed | Result of the follow-up checks after a restart. |
| App Recovered | An app whose restart check failed is healthy again, or an app that relapsed has stayed up for `INCIDENT_STABLE_MS`. |
| Process Status Alert → Process Back Online | An instance is not `online` (a change such as `stopping` → `errored` is a new alert). Not sent for a status that "Restart Failed" already reported; its reminders still are. |
| Process Status Cleared | An instance with an open status alert moved to a status in `IGNORE_STATUSES` (e.g. `errored` → `stopped`). |
| App Removed | Every instance of an app left the PM2 process list (`pm2 delete`, or PM2 restarted without it). Its open alerts are closed. Scaling down is not reported. |
| Required App Missing / Required App Present | A required name disappeared or returned, including a missing name on startup. Replaces App Removed for these apps. |
| HTTP Check Failed / HTTP Check Recovered | An online app failed its GET probe or resumed returning 2xx. |
| Disk Space Alert / Disk Space Recovered | A filesystem was unreadable or below the free space limit, or returned to normal. |
| CPU Anomaly / CPU Anomaly Cleared | CPU exceeded its recent baseline or recovered. |
| Memory Anomaly / Memory Anomaly Cleared | Memory exceeded its recent baseline or recovered. |
| Daily Operations Report / Weekly Operations Report | Summary of completed calendar periods with observations. |
| Monthly SLA Report | Completed monthly observations with per-service SLO and error budget summaries. |
| Infrastructure Alert / Infrastructure Recovered | Host, monitor, boot, TCP, TLS, disk forecast or log check changed state. |
| Automatic Recovery Paused / Automatic Recovery Failed | Restart budget reached or a reserved attempt could not complete. |
| Escalation / Escalation Resolved | Unacknowledged incident crossed a configured delay or recovered. |
| Deployment Regression | A ten-sample mean rose more than 50% following a version change. |
| Notification Test | Operator requested a channel test. |
| High CPU / Memory Usage → Back to Normal | Above the threshold for `RESOURCE_ALERT_SAMPLES` checks in a row. |
| Memory Keeps Growing → Memory Growth Stopped | Opt-in, see [Memory growth](#memory-growth). |
| Off-Hours Summary | What was held back outside `BUSINESS_HOURS`. |
| Monitoring Failed → Monitoring Recovered | `pm2 jlist` could not be run or parsed, or printed nothing. |

With more than one channel configured, an alert counts as sent once one of them
has it. A channel that missed it gets it from a queue (up to 100 alerts per
channel, kept in `STATE_FILE`) that is retried at every check, so the working
channels do not receive it twice.

When more than `ALERT_GROUP_THRESHOLD` alerts with the same title come up in one
check, they are sent as one message that lists the first line of each, without
log excerpts. Apps that restart together are also watched together, so `pm2
restart all` ends in one "Restart Successful" instead of one per app.

An open CPU or memory alert clears at `RESOURCE_CLEAR_PERCENT` of its threshold
(72% for a threshold of 80%), so usage hovering around the threshold does not
alert again and again.

With `RESTART_LOG_LINES` set, "Process Restart Detected" and "Restart Failed"
end with the last lines of the instance's PM2 error log (`pm2 logs --err`),
cut to about 1500 characters.

The first check when no state file exists only records restart counts, so
restarts that happened before the monitor ever ran are not reported. After
that, the schedule writes `STATE_FILE`. A later start of the monitor,
including after a crash or `pm2 restart`, compares against that file: restarts
while it was down are reported, and an alert that is still open is not sent
again. One-off and dry runs do not read or write the file. A restart watch that was
in progress is not resumed; the next check sends the recovery if the app is
healthy, or the usual status alert if it is not.

Checks run only on the `CRON_SCHEDULE`; with the default business-hours
schedule, a restart overnight is reported at the first check of the next
morning (the alert says since when).

## Channels and routing

Each webhook variable is a channel. Add a suffix for more of the same kind:

```bash
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...        # channel "slack"
SLACK_WEBHOOK_URL_OPS=https://hooks.slack.com/services/...    # channel "slack.ops"
WEBHOOK_URL=https://example.com/hook                          # channel "webhook"
ALERT_ROUTES=slack.ops:levels=danger,webhook:apps=api|worker
```

A channel gets every alert unless `ALERT_ROUTES` limits it by `apps`, `levels`
or both. The level is the severity of the problem:

| Severity | Alerts |
| --- | --- |
| `danger` | Process Status Alert, Restart Failed, Monitoring Failed, Required App Missing, HTTP Check Failed |
| `warning` | Process Restart Detected, High CPU / Memory Usage, Memory Keeps Growing, App Removed, Off-Hours Summary, disk alerts, anomalies and reports |

The message that a problem is over goes wherever the problem went. Alerts about
the monitor itself pass every `apps` filter. A message that combines several apps
goes to each channel that matches one of them, so do not rely on `apps` to hide
one app from another team. App names cannot contain `:`, `,` or `|` here.

`WEBHOOK_URL` receives a JSON `POST`:

```json
{"source":"pm2-monitor","app":"api","apps":["api"],"title":"Process Status Alert","message":"…","level":"danger","severity":"danger","timestamp":"2026-12-15T02:31:00.017Z"}
```

`level` is `good` when a problem is over.

## Business hours

By default, nothing is checked outside `CRON_SCHEDULE`. To watch around the clock
without warnings at night:

```bash
CRON_SCHEDULE=* * * * *
BUSINESS_HOURS=1-5 08:00-20:00
```

Outside these hours (in `CRON_TIMEZONE`) only `danger` alerts and their
recoveries are sent. The rest is held, also across a restart of the monitor, and
sent as one "Off-Hours Summary" at the first check of the next business hours. If
you use a heartbeat service, change the schedule there too.

## Memory growth

`MEMORY_GROWTH_PERCENT=20` alerts when an instance's memory rose by at least 20%
over `MEMORY_GROWTH_WINDOW_MS` and kept rising throughout. The window is split
into six parts and the lowest value of each is compared, so garbage collection
and an app that warms up and levels off do not count. The alert closes when memory
stops rising or the process restarts. It uses the status history, so it needs
`WEB_ENABLED=true`, a `MAX_HISTORY` that covers the window, and checks throughout
the window: with the default schedule, nothing is detected in the first 6 hours of
the day. If the settings can never cover it, a warning is printed at startup.

## Muting

```bash
npm run mute -- api 10m && pm2 restart api
```

The running monitor reads the mute at its next check; it needs no restart. While
an app is muted, its restarts are only logged and its alerts stay as they were.
After the mute, the next check reports whatever is still wrong, and closes open
alerts that are fixed. `all` also mutes "Monitoring Failed", for example during
`pm2 update`. A restart is only covered if a check runs before the mute ends, so
mute for longer than the interval of `CRON_SCHEDULE`. The app name is not checked;
make sure it matches `pm2 ls`.

## Optional checks and reports

Start with the settings you need. These examples assume an app named `api`
and an additional required worker. Restart the monitor after editing `.env`.

```dotenv
REQUIRED_APPS=api,worker
HTTP_CHECKS='{"api":"http://127.0.0.1:3000/health"}'
DISK_PATHS=/var/log
ANOMALY_SIGMA=4
REPORTS=daily,weekly
```

Required apps are checked by name. A stopped app is present and follows the
usual status rules. Probes run after a successful PM2 read. HTTP checks run
once per app with an online instance and skip muted or restarting apps.
Use read-only endpoints, including in dry runs. Requests go directly to the
configured URL without following redirects. A skip leaves an open HTTP
problem untouched. Disk checks use free space available to this user.

Anomaly detection compares each instance with its previous 20 online samples
using the median plus `ANOMALY_SIGMA × 1.4826 × median absolute deviation`.
The minimum increase is 10 CPU percentage points or 32 MB. Missing samples
delay learning. The first breach freezes the threshold during the spike.
The usual consecutive sample and recovery settings apply. Fixed limits remain
independent. With the web server off the baseline history stays in memory.

Reports count **observed checks**, so a 100% healthy rate covers only the
times the monitor ran. A failed PM2 read, a non-ignored down process or a failed
required, HTTP or disk check counts as unhealthy. A continuous unhealthy run
counts as one outage start. CPU and memory are means of available online
instance readings. Days and Monday-based weeks follow `CRON_TIMEZONE`.
The first eligible check after a period ends sends its summary, respecting
business hours. Up to 14 unsent periods of each kind survive restarts.
One-off runs skip reporting.

For a multi-server dashboard, install this version on each server and set
`MONITOR_PEERS` on the central monitor. Use trusted HTTPS origins and each
peer's own `STATUS_TOKEN`. The central server requests only `/overview`,
caches results for 15 seconds and shows unreachable or unauthorized peers
as unavailable. Browsers receive only aliases, counts, times and readiness.

```dotenv
MONITOR_PEERS='{"east":{"url":"https://east.example.org","token":"replace-me"}}'
```

## Configuration reference

| Variable | Default | Description |
| --- | --- | --- |
| `SLACK_WEBHOOK_URL` | required* | Slack Incoming Webhook URL. (*At least one Slack, Discord or generic webhook is required unless `DRY_RUN`). |
| `DISCORD_WEBHOOK_URL` | empty | Optional Discord Webhook URL. Can be used instead of or alongside Slack. |
| `DISCORD_TIMEOUT_MS` | `10000` | Discord webhook request timeout. |
| `WEBHOOK_URL` | empty | Generic webhook that receives alerts as JSON. |
| `WEBHOOK_TIMEOUT_MS` | `10000` | Generic webhook request timeout. |
| `SLACK_WEBHOOK_URL_<NAME>`, `DISCORD_WEBHOOK_URL_<NAME>`, `WEBHOOK_URL_<NAME>` | empty | More channels of the same kind. `<NAME>` is upper case letters, digits and `_`. |
| `ALERT_ROUTES` | empty | Which alerts a channel gets: `slack.ops:apps=api\|worker:levels=danger`, comma-separated. See [Channels and routing](#channels-and-routing). |
| `BUSINESS_HOURS` | empty | Weekdays and times such as `1-5 08:00-20:00`. Outside them only `danger` alerts are sent. See [Business hours](#business-hours). |
| `DRY_RUN` | `false` | Log alerts instead of sending them (same as `--dry-run`). |
| `PM2_BIN` | `pm2` (`pm2.cmd` on Windows) | PM2 executable name or path. |
| `CRON_SCHEDULE` | `*/1 8-19 * * 1-5` | Check schedule in node-cron syntax. |
| `CRON_TIMEZONE` | `Asia/Seoul` | IANA time zone for the schedule and alert times. |
| `EXCLUDED_APPS` | `pm2-monitor,pm2-logrotate` | Comma-separated PM2 app names to ignore. |
| `IGNORE_STATUSES` | empty | Comma-separated PM2 statuses that are not reported, e.g. `stopped`. Allowed: `stopped`, `stopping`, `launching`, `errored`, `one-launch-status`, `waiting restart`. An instance in such a status also counts as fine for restart checks. Note that an app with `autorestart: false` that crashes is `stopped` too. |
| `WINDOWS_USAGE_FALLBACK` | `true` | Windows only: when PM2 reports 0 memory for an online process, read CPU/memory from Windows (`Get-Process`) instead. |
| `CPU_THRESHOLD` | `80` | CPU percentage alert threshold. |
| `MEMORY_THRESHOLD_MB` | `450` | Memory alert threshold in MB. |
| `APP_THRESHOLDS` | empty | Per-app overrides, comma-separated: `api:cpu=95:memoryMb=1024, worker:memoryMb=200`. `cpu` and `memoryMb` are optional; an omitted one keeps the global threshold. App names cannot contain `:` or `,`. |
| `RESOURCE_ALERT_SAMPLES` | `2` | Consecutive checks above a threshold before alerting. |
| `RESOURCE_CLEAR_PERCENT` | `90` | An open CPU/memory alert clears at or below this percentage of its threshold. `100` clears it at the threshold itself. |
| `MEMORY_GROWTH_PERCENT` | `0` (off) | Alert when memory keeps rising by this much over the window. See [Memory growth](#memory-growth). |
| `MEMORY_GROWTH_WINDOW_MS` | `21600000` (6 h) | Window for memory growth (min 30 minutes). |
| `ALERT_GROUP_THRESHOLD` | `5` | More alerts of one kind than this in one check are sent as one message; `0` never groups. |
| `MUTE_FILE` | `./monitor-mutes.json` | File the mute commands write and the monitor reads. A relative path is relative to the project directory. |
| `ALERT_REPEAT_MS` | `1800000` (30 min) | Reminder interval while a problem lasts; `0` turns reminders off. `THROTTLE_DURATION_MS` is accepted as the old name (values under 5 min are ignored with a warning). |
| `INCIDENT_STABLE_MS` | `600000` (10 min) | How long an app must stay up after a restart before the incident closes. A restart within this time is reported once as a relapse, and later ones are logged until the app stays up this long. `0` closes the incident at the first success. |
| `RESTART_LOG_LINES` | `0` (off) | Lines of the app's error log to attach to restart alerts (max 50). Logs can contain secrets and are sent to Slack, so this is off by default. |
| `HEARTBEAT_URL` | empty | URL requested (GET) after every check that could read PM2. See [Heartbeat](#heartbeat). Not used by dry or one-off runs. |
| `HEARTBEAT_TIMEOUT_MS` | `10000` | Heartbeat request timeout. |
| `HEARTBEAT_PAUSE_AFTER_FAILURES` | `0` (off) | Skip the heartbeat after this many checks in a row in which alerts were due but reached no channel. |
| `RECHECK_INTERVAL_MS` | `5000` | Interval between follow-up checks after a restart (min 1000). |
| `RECHECK_MAX_ATTEMPTS` | `12` | Number of follow-up checks after a restart. |
| `SLACK_TIMEOUT_MS` | `10000` | Slack request timeout. |
| `RUN_ONCE` | `false` | Run one check and exit (same as `--once`). |
| `WEB_ENABLED` | `true` | Enable the status endpoint and history file. |
| `HOST` | `127.0.0.1` | Bind address for the status endpoint. |
| `PORT` | `3031` | Port for the status endpoint. |
| `STATUS_LOG_FILE` | `./status-history.json` | File the status history is saved to. A relative path is relative to the project directory, like `.env`. |
| `MAX_HISTORY` | `1440` | Number of snapshots to keep. |
| `STATUS_SAVE_INTERVAL_MS` | `300000` (5 min) | How often the history file is rewritten; `0` saves after every check. Unsaved snapshots are written on shutdown. |
| `STATUS_TOKEN` | empty | Bearer token for `/status`. Required when `HOST` is not a loopback address. |
| `ADMIN_TOKEN` | empty | Separate bearer for acknowledgments and reads. Requires a distinct STATUS_TOKEN and at least 16 characters. |
| `PLATFORM` | `{}` | JSON options for the [operations features](PLATFORM.md). |
| `PM2_MONITOR_DIR` | script directory | Set in the process environment before startup to override the configuration and data directory. The installed CLI defaults to the current directory. |
| `REQUIRED_APPS` | empty | Comma-separated PM2 names that must be present, even at startup. |
| `HTTP_CHECKS` | `{}` | JSON map of PM2 names to HTTP(S) URLs, up to 32. |
| `HTTP_CHECK_TIMEOUT_MS` | `5000` | Per-request timeout in milliseconds, 100–60000. |
| `DISK_PATHS` | empty | Comma-separated local paths, e.g. `/` or `C:\`. |
| `DISK_MIN_FREE_PERCENT` | `10` | Minimum free space per filesystem, 1–95%. |
| `ANOMALY_SIGMA` | `0` | Robust deviation multiplier up to 20. Zero disables it. Requires MAX_HISTORY ≥ 20 when enabled. |
| `REPORTS` | empty | Comma-separated daily, weekly and monthly reports. |
| `MONITOR_PEERS` | `{}` | JSON map of up to 32 aliases to objects with an origin `url` and optional `token`. |
| `STATUS_STALE_AFTER_MS` | `0` | Maximum age in milliseconds of the last successful check, measured from its start. Zero disables expiry. |
| `STATUS_ALLOWED_HOSTS` | empty | Comma-separated host names, without port, that may be used to reach the status endpoint besides `localhost`, `127.0.0.1` and `[::1]`. Only used without `STATUS_TOKEN`. |
| `STATE_FILE` | `./monitor-state.json` | Alert and incident state. A relative path is relative to the project directory. Not read or written by one-off or dry runs. |
| `STATE_SAVE_INTERVAL_MS` | `0` | How often that file is rewritten; `0` saves after every check and after each restart watch. Shutdown always saves. |

## Heartbeat

The monitor cannot report that it has stopped, so pair it with a heartbeat
("dead man's switch") service: Healthchecks.io, an Uptime Kuma push monitor,
Better Stack, Cronitor and similar. Create a check there, then set its ping URL:

```bash
HEARTBEAT_URL=https://hc-ping.com/<your-uuid>
```

The URL is requested after every check that could read PM2, so the service
alerts you when the monitor process dies, hangs, or loses access to PM2 (that
last case also sends "Monitoring Failed" to Slack). Configure the check with
the same schedule as `CRON_SCHEDULE`; with the default business-hours schedule,
a plain "every minute" check would alert every night. Healthchecks.io accepts
the cron expression and time zone directly. The URL is treated as a secret:
logs show only its origin.

A revoked webhook is invisible to the channel it belongs to. With
`HEARTBEAT_PAUSE_AFTER_FAILURES=3`, the heartbeat stops when alerts have reached
no channel in 3 checks in a row, so the heartbeat service tells you. It resumes
with the next delivered alert, or when no alert is waiting any more.
`/healthz` (`deliveryOk`) and `/metrics` also show a single failing channel.

## Web Dashboard and Endpoints

```text
GET /                     Built-in interactive HTML web dashboard
GET /dashboard            Same as GET /
GET /readyz               Public readiness probe (200 or 503)
GET /operations           Local checks, notification timeline and reporting buckets
GET /overview             Local readiness, last successful check and counts for peers
GET /fleet                Summaries from configured peers
GET /healthz              {"ok":true,"lastCycleAt":"…","lastCheckOk":true,"running":false,"nextCheckAt":"…","deliveryOk":true}  (+ "watchingRestarts" when authorized)
GET /metrics              Metrics in the Prometheus text format
GET /alerts               Open alerts, incidents, mutes and delivery counters (JSON)
GET /status[?limit=N]     Status snapshots, newest first (JSON)
GET /status/latest        The most recent snapshot, or null
GET /status/trends[?limit=N]  CPU and memory series per instance, oldest first (JSON, at most 120 points)
```

`/operations`, `/overview` and `/fleet` use the same authorization as `/status`.
The timeline keeps the newest 200 notification attempts without message bodies
or log excerpts. Outcomes are held, failed or accepted. Acceptance follows
the routing policy and does not imply delivery to every channel.

Use **`GET /healthz` for liveness** and **`GET /readyz` for monitoring readiness**.
The public readiness probe returns HTTP 503 before the first successful poll, after a failed poll,
when a channel has consecutive delivery failures, or when the last successful poll has expired.
Otherwise it returns 200, even if a monitored app is down. The JSON fields are
`ok`, `lastCheckOk`, `deliveryOk` and `stale`. No token is needed. Use this probe to
alert an external uptime checker. Restarting the monitor won't fix an unavailable webhook.

For checks every minute, try `STATUS_STALE_AFTER_MS=180000` to catch a stalled scheduler.
Allow time for the longest scheduled gap and slow checks. With expiry enabled, `/healthz`
includes `stale` and the dashboard flags overdue data. Prometheus exposes
`pm2_monitor_ready` and `pm2_monitor_stale` as 0 or 1. Expired process samples disappear
from `/metrics`, while `/status` retains history. A channel failure alone keeps samples visible.

Open `http://localhost:3031` in your browser to view the **Web Dashboard** with the state of the monitor, open problems, and CPU and memory trends of each process. If `STATUS_TOKEN` is set, the dashboard provides a token entry dialog stored in local storage.

`/metrics` outputs standard Prometheus gauges and counters (`pm2_monitor_up`, `pm2_monitor_last_check_success`, `pm2_monitor_last_check_timestamp_seconds`, `pm2_process_status`, `pm2_process_cpu_percent`, `pm2_process_memory_bytes`, `pm2_process_restarts_total`, `pm2_process_uptime_seconds`, `pm2_monitor_open_alerts`, `pm2_monitor_notifications_total`, `pm2_monitor_notifications_pending`) for scraping with Prometheus or Grafana Agent. The `pm2_process_*` series are left out until the first check has finished and while PM2 cannot be read, so old values are not mistaken for current ones.

Each snapshot looks like
`{"timestamp":"2026-11-12T02:31:00.017Z","processes":[{"pm_id":0,"name":"api","status":"online","restarts":3,"cpu":2,"memory":50,…}]}`.
Timestamps are ISO 8601 in UTC; `memory` is in MB. `cpu` and `memory` are
`null` when the value could not be read (see the Windows note under
[Known limitations](#known-limitations)); they are never reported as `0` in
that case.

By default the endpoint binds to `127.0.0.1` and, without a token, answers only
requests addressed to a loopback name or one in `STATUS_ALLOWED_HOSTS`. If you set `HOST=0.0.0.0`, also
set `STATUS_TOKEN`; otherwise `/status`, `/alerts` and `/metrics` answer 401. `/healthz` needs no token,
but lists the apps under a restart watch (`watchingRestarts`) only to clients
that may read `/status`. One-off runs (`--once`, `npm run dry-run`) neither
start the endpoint nor write `status-history.json` or `monitor-state.json`. A
scheduled `--dry-run` serves the endpoint but writes neither file.

```bash
curl -H "Authorization: Bearer $STATUS_TOKEN" http://127.0.0.1:3031/status?limit=5
curl -H "Authorization: Bearer $STATUS_TOKEN" http://127.0.0.1:3031/metrics
```

## Upgrading from 4.3.0

Install the GitHub release tarball directly. Its package name is now
`@jwjp/pm2-monitor` and the executable is still `pm2-monitor`. Existing JSON
and SQLite data remain in place. New observation counters start on upgrade.
Restart budgets survive monitor restarts, while the consecutive failure
counter resets on process identity change or PM2 read error. Optional driver
packages are resolved from the configuration directory. Back up this directory
and use the same operating system account. See [V5.md](V5.md).

## Upgrading from 3.6.0

Run `npm ci`. Each scheduled monitor now requires exclusive access to its
state path. JSON writes maintain a .bak copy, and a sibling .incidents file
holds recent observations. Protect that directory and allow extra disk space.
The HTTP server defaults to 600 requests per IP per minute. Outbound alert
URLs must be final destinations because redirects are disabled. Logs and
messages undergo best-effort redaction. Optional SQLite requires a Node
build with node:sqlite available (tested on Node 24). See [PLATFORM.md](PLATFORM.md).

## Upgrading from 3.5.1

- **Without `STATUS_TOKEN`, `/status`, `/alerts` and `/metrics` answer 403 to
  requests for another host name** than `localhost`, `127.0.0.1` or `[::1]`. This
  keeps web pages from reading them through DNS rebinding. If you use a reverse
  proxy that passes on its own `Host`, or scrape `host.docker.internal`, set
  `STATUS_TOKEN` or list that name in `STATUS_ALLOWED_HOSTS`.
- A startup warning says when `MEMORY_GROWTH_PERCENT` cannot work because
  `MAX_HISTORY` and `CRON_SCHEDULE` never cover the window.

## Upgrading from 3.5.0

Nothing to change.

- On Windows, a `pm2 jlist` that does not answer within 30 seconds is now
  stopped completely. Each one used to leave a `node` process behind.
- Durations of a day or more are shown as `2d 3h` instead of `51h`.
- `npm run audit` is gone; use `npm audit`.

## Upgrading from 3.4

- **Results of restart checks are grouped too**, when more than
  `ALERT_GROUP_THRESHOLD` apps that restarted together finish together.

## Upgrading from 3.3

Nothing to change. Extra channels, `ALERT_ROUTES`, `BUSINESS_HOURS` and
`MEMORY_GROWTH_PERCENT` are opt-in. If your environment already has a variable
named `WEBHOOK_URL` (or one starting with `WEBHOOK_URL_`, `SLACK_WEBHOOK_URL_` or
`DISCORD_WEBHOOK_URL_`), it is now used as a channel.

## Upgrading from 3.2.1

- **More than 5 alerts of one kind in a check are now one message.** Set
  `ALERT_GROUP_THRESHOLD=0` for one message each.
- **CPU and memory alerts clear at 90% of the threshold** instead of at the
  threshold. Set `RESOURCE_CLEAR_PERCENT=100` for the old behavior.
- `pm2_process_*` metrics are absent while PM2 cannot be read. Alert on
  `pm2_monitor_last_check_success` for that case.

## Upgrading from 3.2.0

- **`pm2_monitor_up` is now always 1** while the monitor answers. It used to be 1
  only while a check was running. To alert on failing checks, use
  `pm2_monitor_last_check_success` or the age of
  `pm2_monitor_last_check_timestamp_seconds`.
- **A scheduled `--dry-run` no longer writes `STATE_FILE` or the history file.**
  It used to record alerts as sent, so the real monitor kept quiet about them.
  If you ran one in the live directory, delete `monitor-state.json` once.

## Upgrading from 3.1

- **Web Dashboard and Prometheus Metrics are included.** Access `/` or `/dashboard` in your browser for a visual status view, or scrape `/metrics` with Prometheus.
- **Discord Webhooks are supported.** Set `DISCORD_WEBHOOK_URL` to send alerts to Discord, or use both Slack and Discord simultaneously.

## Upgrading from 3.0

- **Open alerts survive a restart of the monitor.** The scheduled process
  writes `monitor-state.json` (`STATE_FILE`). The first run after this upgrade
  still has no file, so it only records a baseline. From the next run on, a
  restart of the monitor reports restarts that happened while it was down and
  does not repeat an alert that is still open. One-off runs leave the file
  alone. Delete the file to force a fresh baseline.
- **Per-app thresholds** are optional (`APP_THRESHOLDS`). When unset, every
  app still uses `CPU_THRESHOLD` and `MEMORY_THRESHOLD_MB`.

## Upgrading from 2.x

- **Node.js 22 or later is required.** Node 18 and 20 are end-of-life.
- **"App Removed" is new.** Deleting an app from PM2 (or restarting PM2 without
  it) now sends one alert; it used to be silent.
- Everything else is opt-in: `IGNORE_STATUSES`, `RESTART_LOG_LINES` and
  `HEARTBEAT_URL` are off by default.

## Upgrading from 1.x

- **History timestamps** in `/status` and `status-history.json` are now ISO 8601
  in UTC (`2026-11-12T02:31:00.017Z`) instead of a US-formatted local time.
  Update dashboards that parse the old format.
- **`THROTTLE_DURATION_MS` now means the reminder interval** (it is read as
  `ALERT_REPEAT_MS`). Problems are alerted once when they start and once when
  they clear. A value under 5 minutes, such as the old default `30000`, would
  send a reminder at every check, so it is ignored with a startup warning and
  the 30-minute default is used. Remove it or set `ALERT_REPEAT_MS` instead;
  `ALERT_REPEAT_MS` is always taken as given.
- **The default `CRON_TIMEZONE` is now `Asia/Seoul`** (was `America/New_York`).
  The default schedule therefore runs 08:00–19:59 Korean time on weekdays, and
  alert times are shown in Korean time (as `GMT+9`). Set `CRON_TIMEZONE` to keep another zone.
- **CPU and memory alerts wait for 2 consecutive checks** by default. Set
  `RESOURCE_ALERT_SAMPLES=1` for the old behavior.
- **`.env` is read from the project directory**, not the working directory, and
  `ecosystem.config.cjs` no longer sets `PORT`, `HOST` or `WEB_ENABLED`.
- **Re-create the PM2 process** so the updated `ecosystem.config.cjs` takes
  effect: `pm2 delete pm2-monitor && npm start`, then `pm2 save` if you use
  `pm2 startup`. `pm2 restart` keeps the old process options, including the
  `env` block and without `shutdown_with_message`.
- **Invalid settings stop startup** instead of silently falling back to defaults.
  Run `npm run dry-run` after upgrading to see any configuration errors.
- `/healthz` now also returns `lastCycleAt` and `running`, plus
  `watchingRestarts` for authorized clients.

## Known limitations

- **PM2 reports CPU and memory as 0 on recent Windows 11.** PM2 reads process
  usage through `wmic`, which those builds no longer include. The monitor then
  reads usage from Windows itself (`WINDOWS_USAGE_FALLBACK`, on by default),
  which starts one PowerShell per check. CPU is measured between two readings,
  so the first check after a process starts has `cpu: null`. A failed lookup
  leaves both `cpu` and `memory` as `null` for that check. Those samples are
  skipped, so they do not raise or clear a resource alert. `/status` history
  contains these values; `pm2 ls` still shows 0.
- **A crash loop may never become `errored`.** PM2 only counts a restart against
  `max_restarts` when the process lived shorter than `min_uptime` (1s by
  default). An app that crashes after a few seconds keeps restarting while
  showing `online`. The monitor reports this as one incident and logs later
  restarts quietly until the app is stable or the reminder interval passes.
  If the app crashes during the follow-up checks, that is "Restart Detected"
  followed by "Restart Failed". If it crashes later, after "Restart
  Successful", one more "Restart Detected" says that it restarted again. In
  both cases "App Recovered" follows once it stays up for `INCIDENT_STABLE_MS`.
- **Checks only run on the schedule.** Restarts between checks are counted and
  reported at the next check; the exact time of each restart is not known.

## Development

```bash
npm install
npm test            # unit and integration tests, no PM2 or Slack needed
npm run dry-run     # one real check against the local PM2, alerts printed only
PM2_BIN=pm2 npm run test:pm2   # full run under a real PM2 (stop your own PM2 first on Windows)
```

See [AGENTS.md](AGENTS.md) for the architecture, design rules and how to test
against a real but isolated PM2 daemon.

## Project layout

```text
pm2-monitor.js     entry point: loads .env, wires everything, schedules checks
src/config.js      reads and validates settings
src/pm2.js         runs `pm2 jlist` and normalizes its output
src/usage.js       CPU/memory from Windows when PM2 cannot read them
src/logs.js        reads the end of an app's error log for restart alerts
src/heartbeat.js   pings HEARTBEAT_URL after each successful check
src/monitor.js     restart detection, follow-up checks, status/resource alerts
src/alerts.js      alert state (start, reminder, resolve)
src/notifier.js    payloads, routing and delivery per channel (or dry-run logging)
src/hours.js       business hours
src/trends.js      trend series and memory growth detection
src/json-file.js   atomic, rate-limited JSON file writes
src/history.js     in-memory status history persisted to a JSON file
src/state.js       alert and incident state persisted across monitor restarts
src/dashboard.js   self-contained HTML dashboard
src/mutes.js       mute commands and the mute file
src/server.js      /healthz, /status, /alerts, /metrics and dashboard endpoints
test/              tests (npm test)
integration/       test against a real PM2 (npm run test:pm2)
```

## Security notes

- Do not commit real webhook URLs. Keep `.env` private; `.env.example` is safe to commit.
- `RESTART_LOG_LINES` sends lines of your apps' error logs to Slack. Enable it
  only if those logs do not contain secrets or personal data.
- `status-history.json`, `monitor-state.json` and `monitor-mutes.json` are runtime data and are ignored by Git.
- Keep dependencies patched with Dependabot and `npm audit`.

## License

Unlicense
