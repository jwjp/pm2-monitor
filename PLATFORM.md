# Operations guide

## Install and try

Use Node 24 or newer for the SQLite examples. Download the release assets
and verify them with `sha256sum -c SHA256SUMS` in the download directory.
The npm registry package with the same name belongs to another publisher.

```sh
npm install -g ./pm2-monitor-5.0.0.tgz
mkdir my-monitor
cd my-monitor
pm2-monitor demo
```

Open http://127.0.0.1:3031/console and /public. Stop the demo before starting
the monitor. The installed executable uses the current directory. From a
source checkout use `node pm2-monitor.js` followed by the same arguments.

| Command | Effect |
| --- | --- |
| init or init --yes | Create a private .env without overwriting. Start in dry mode. |
| doctor / validate | Check settings, with PATH and write access checks in doctor. No PM2 calls. |
| test-notification | Send one test per configured channel, including escalation targets. DRY_RUN logs only. |
| status / report | Read the running monitor's /overview or /operations. |
| deploy api v1 | Register the current version before the next check. Repeat with v2 on deployment. |
| migrate | Copy JSON history into the configured SQLite database, deduplicating timestamps. Original file retained. |
| failures / replay 12 | Inspect the last 100 archived failure IDs or send one ID to its original channel. |
| no arguments | Begin scheduled monitoring. Keep the existing monitor stopped when replacing it. |

Set a delivery channel and `DRY_RUN=false` to enable real sends. Protect the
configuration directory. Keep it out of web roots, images and source control.
Never run two monitors with the same STATE_FILE. After a crash check the owner
of any remaining lock before removing it. Use separate paths for all stores.

## Configuration

Set PLATFORM to one single-quoted JSON object in .env. Use a subset of
[the example](platform.example.json). Unset fields leave optional actions off.

```dotenv
CRON_SCHEDULE=* * * * *
HTTP_CHECKS='{"api":"http://127.0.0.1:8080/health"}'
DISK_PATHS=/
PLATFORM='{"host":true,"cpu":90,"diskHours":24,"tls":{"web":"example.org:443"},"tcp":{"db":"127.0.0.1:5432"},"sqlite":"ops.sqlite","public":{"api":"Checkout"}}'
```

| Field | Meaning |
| --- | --- |
| host | Collect CPU %, memory %, swap %, one-minute load, rx/tx byte counters, monitor RSS in MiB and maximum event loop delay in ms. Compare boot times and PM2 daemon PIDs. Container readings depend on the namespace. |
| cpu, memory, swap, load, rss, lag | Integer host limits in those units. Setting any enables sampling. Load is unavailable on Windows. CPU needs a previous sample. |
| tcp, tls | Maps of label to hostname:port. Four-second deadlines. TLS verifies trust and remaining certificate days. |
| certDays | Alert at or below this many days (21). |
| logs, logMB | Map of label to file. Alert on unreadable file or growth of at least 50 MiB by default between checks. |
| diskHours | Warn when a linear extrapolation from the first to last of up to 60 samples predicts exhaustion inside this many hours. Requires DISK_PATHS and at least three samples. |
| runbooks | Map of app to trusted HTTP(S) guide URL. Avoid embedded credentials. |
| dependencies | Map of downstream app to upstream PM2 name. Concurrent HTTP symptoms are grouped with the upstream failure. Child recovery automation waits for the parent. |
| maintenance | Map of app or * to a recurring BUSINESS_HOURS expression such as 1-5 02:00-03:00. Uses CRON_TIMEZONE. |
| repair | Array of exact HTTP_CHECKS app names. Empty by default. |
| failures, cooldownMinutes, maxRestarts | Defaults 3 failed HTTP observations, 10 minutes between attempts and 2 attempts per rolling hour per app. |
| escalate | Array of stages like [{"minutes":5,"channel":"ops"}]. Each targets the exact channel name and bypasses ordinary filters. |
| public | Explicit PM2 app to public alias map. Enables /public and /public.json. |
| language | en or ko. Korean notification titles and status lines preserve English diagnostics, units and raw logs. |
| channels | Additional notification objects below. |
| sqlite, retentionDays | Database path and history retention (90 days). Without sqlite, use JSON. |
| reload | At check boundaries validate .env before reloading resource thresholds, sample and clear rules, business hours, maintenance, runbooks and dependencies. Other settings require restart. Environment overrides still win. |
| rate | Maximum HTTP requests per client IP per minute (600). A reverse proxy shares its allowance. |

### Recovery and incident handling

For a test deployment with a single instance, use
`PLATFORM='{"repair":["api"],"failures":3,"cooldownMinutes":10,"maxRestarts":2}'`.
This can interrupt real requests. Start with probes alone. Only scheduled
non-dry checks can restart an online process. Acknowledgment, maintenance,
restart watches, dependency outages and multiple instances prevent the action.
A reservation goes to disk before a second PM2 list verifies the instance.
The monitor invokes PM2 restart by numeric ID. Failed attempts consume budget.
The breaker reopens as old attempts age out. Review the audit table after any
automatic action.

The console shows ten recent observations before an incident, up to ten after,
restart deltas, optional RESTART_LOG_LINES excerpts and rule-based hints.
Redaction covers common secrets, email and Korean mobile formats, with no
guarantee of finding every sensitive value. Leave log capture off for private
applications. The deployment comparison needs two version markers separated
by checks. It compares up to ten baseline samples with ten post-change checks.

Use a separate ADMIN_TOKEN to acknowledge a record and set its owner. An
acknowledged record stops further escalation and repair until it closes.
Read tokens can see diagnostics and owner information. Use TLS outside loopback.
The public endpoint exposes only aliases, observation counts over 90 UTC days,
maintenance windows and incident times. Counts exclude maintenance and gaps
between observations. Publish only /public and /public.json through a proxy.
Read [OpenAPI](openapi.json) for the full endpoint list. /events sends
refresh notifications, /aggregate?interval=hour or day reads UTC SQLite buckets.
The console exports the selected process series and the incident list to CSV.

### Additional channels

Add objects to PLATFORM.channels. The following are placeholders only.

```json
[
  {"name":"ops","type":"telegram","token":"123:replace","chat":"-123","escalationOnly":true},
  {"name":"team","type":"teams","url":"https://example.org/teams"},
  {"name":"push","type":"ntfy","url":"https://example.org/topic","token":"replace"},
  {"name":"local","type":"gotify","url":"https://example.org/message","token":"replace"},
  {"name":"mail","type":"smtp","url":"smtps://user:password@example.org:465","from":"ops@example.org","to":"team@example.org"},
  {"name":"hook","type":"custom","url":"https://example.org/notify","template":{"body":"{{title}} · {{app}} · {{message}}"}}
]
```

Teams expects a webhook accepting a text field. SMTP requires TLS. Use URL
encoding for credentials. Custom JSON string substitutions support app,
message, title, severity, level and at (epoch milliseconds). Set escalationOnly
to reserve a channel for escalation and manual tests. Configure a primary
channel too. SQLite records failed attempts independently of the retry queue.
Manual replay can duplicate an automatically retried notification. The failure
archive remains until replay, including after history retention expires.

## Docker

```sh
docker load -i pm2-monitor-5.0.0-linux-amd64.tar
# Set STATUS_TOKEN in the shell or a private .env first
docker compose -f compose.yaml up -d --no-build
```

The published Linux amd64 image starts an offline demo by default. It runs
as node (uid 1000), binds through 127.0.0.1:3031 and stores data in /data.
For real monitoring replace the command with ["--dry-run"] first, supply
configuration via env_file, and use the monitored PM2 environment. A container
cannot see the host daemon automatically. On Linux only, share the trusted
PM2_HOME directory at its original path with matching UID, PM2_HOME and PM2
version. PM2 socket access grants control over those applications. Mount logs
read-only. Prefer a native installation for host metrics and Windows PM2.
For live mode set command to [] and configure a real channel. Never mount the
Docker socket. Build locally with docker compose build in the source checkout.

## Release maintenance

Use npm run release:prepare -- patch (or minor / major) on a clean branch to
advance the package version and generate changelog entries from Git. Review
and commit the result. Run npm run check and npm run release:bundle. Verify
the archive before publishing. The release workflow builds artifacts from
a matching tag and generates release notes.
