import { execFile as callbackExecFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFile = promisify(callbackExecFile);

const JLIST_TIMEOUT_MS = 30 * 1000;
const EXEC_OPTIONS = { windowsHide: true, maxBuffer: 20 * 1024 * 1024 };

/**
 * Runs `pm2 jlist` and returns the normalized, filtered process list. With a
 * `usageReader` (see src/usage.js), CPU and memory that PM2 could not read are
 * filled in from the operating system.
 */
export async function listPm2Processes({ pm2Bin, excludedApps }, { usageReader = null, logger = console, timeoutMs = JLIST_TIMEOUT_MS } = {}) {
  const stdout = await runJlist(pm2Bin, timeoutMs);
  const processes = parseJlist(stdout, excludedApps);
  if (usageReader) await fillMissingUsage(processes, usageReader, logger);
  return processes;
}

/**
 * Lets callers that overlap share one run of `fn`. After `pm2 restart all`,
 * every app has a restart watch polling at the same moment; without this each
 * of them starts its own PM2 process.
 */
export function shareInFlight(fn) {
  let current = null;
  return () => {
    current ??= Promise.resolve().then(fn).finally(() => { current = null; });
    return current;
  };
}

let usageWarned = false;

/**
 * An online process always uses some memory, so 0 means PM2 could not read
 * usage (no `wmic` on recent Windows 11). Only those processes are looked up.
 */
export async function fillMissingUsage(processes, usageReader, logger = console) {
  const missing = processes.filter((p) => p.status === 'online' && p.pid > 0 && p.memory === 0);
  if (missing.length === 0) return;

  let usage;
  try {
    usage = await usageReader.read(missing.map((p) => p.pid));
    usageWarned = false;
  } catch (error) {
    // Unknown, not zero: a failed read must not look like the process went idle.
    if (!usageWarned) logger.warn(`[Warn] Could not read CPU/memory from Windows: ${error.message}`);
    usageWarned = true;
    for (const proc of missing) markUsageUnknown(proc);
    return;
  }

  for (const proc of missing) {
    const found = usage.get(proc.pid);
    if (!found) {
      markUsageUnknown(proc);
      continue;
    }
    proc.memory = roundMb(found.memoryBytes);
    // Null until a second reading of this pid exists. Zero would clear a high-CPU alert.
    proc.cpu = found.cpu;
  }
}

function markUsageUnknown(proc) {
  proc.cpu = null;
  proc.memory = null;
}

async function runJlist(pm2Bin, timeoutMs) {
  if (process.platform !== 'win32') {
    try {
      return (await execFile(pm2Bin, ['jlist'], { ...EXEC_OPTIONS, timeout: timeoutMs })).stdout;
    } catch (error) {
      if (error.killed && error.signal) throw jlistTimeoutError(pm2Bin, timeoutMs);
      throw jlistError(pm2Bin, error.stderr || error.message);
    }
  }

  // On Windows, pm2 is a .cmd shim that can only be launched through cmd.exe.
  // With /s, cmd strips the outer quotes, so the inner quotes keep paths with spaces intact.
  // Output is read as bytes: PM2 writes UTF-8, but cmd.exe's own messages
  // ("... is not recognized") use the console code page, e.g. CP949 on Korean Windows.
  const options = { ...EXEC_OPTIONS, windowsVerbatimArguments: true, encoding: 'buffer' };
  const running = execFile(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${pm2Bin}" jlist"`], options);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killShim(running.child);
  }, timeoutMs);
  try {
    const { stdout } = await running;
    return stdout.toString('utf8');
  } catch (error) {
    if (timedOut) throw jlistTimeoutError(pm2Bin, timeoutMs);
    const stderr = Buffer.isBuffer(error.stderr) && error.stderr.length > 0 ? await decodeConsoleOutput(error.stderr) : '';
    throw jlistError(pm2Bin, stderr || error.message);
  } finally {
    clearTimeout(timer);
  }
}

// Stops the direct children of cmd.exe, i.e. the PM2 command line. Not the whole
// tree (`taskkill /T`): when no PM2 daemon was running, `pm2 jlist` started one,
// and that has to survive. Windows reuses pids, so an older process that names
// this pid as its parent belongs to someone else.
const KILL_CHILDREN_SCRIPT = [
  '$ErrorActionPreference = "SilentlyContinue"',
  '$shim = Get-CimInstance Win32_Process -Filter "ProcessId=$env:PM2_MONITOR_PID"',
  'if ($shim) {',
  '  Get-CimInstance Win32_Process -Filter "ParentProcessId=$env:PM2_MONITOR_PID" |',
  '    Where-Object { $_.Name -ne "conhost.exe" -and $_.CreationDate -ge $shim.CreationDate } |',
  '    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }',
  '}',
].join('\n');

/**
 * Ends a `pm2 jlist` that does not answer. Killing only cmd.exe, as the
 * `timeout` option of execFile does, leaves PM2's own process behind, one more
 * at every check while the daemon hangs.
 */
async function killShim(child) {
  await execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', KILL_CHILDREN_SCRIPT], {
    windowsHide: true,
    timeout: 15 * 1000,
    env: { ...process.env, PM2_MONITOR_PID: String(child.pid) },
  }).catch(() => {}); // Best effort; cmd.exe is ended below in any case.
  child.kill();
  // A survivor would hold the pipes open, and the check would never finish.
  child.stdout.destroy();
  child.stderr.destroy();
}

function jlistTimeoutError(pm2Bin, timeoutMs) {
  return new Error(`'${pm2Bin} jlist' did not answer within ${timeoutMs / 1000} seconds and was stopped. The PM2 daemon may be hung.`);
}

function jlistError(pm2Bin, detail) {
  const text = String(detail ?? '').replace(/\s*\r?\n\s*/g, ' ').trim();
  return new Error(`Failed to run '${pm2Bin} jlist'. Check that PM2 is installed and PM2_BIN is correct. ${text}`.trim());
}

// Windows code pages that TextDecoder supports, by number.
const CODE_PAGE_LABELS = {
  866: 'ibm866', 874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5',
  1250: 'windows-1250', 1251: 'windows-1251', 1252: 'windows-1252', 1253: 'windows-1253',
  1254: 'windows-1254', 1255: 'windows-1255', 1256: 'windows-1256', 1257: 'windows-1257', 1258: 'windows-1258',
};

/** Decodes cmd.exe output: UTF-8 when valid, otherwise the console code page. */
export async function decodeConsoleOutput(bytes, getCodePage = readConsoleCodePage) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    const label = CODE_PAGE_LABELS[await getCodePage().catch(() => null)] ?? 'utf-8';
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes); // Runtime without full ICU.
    }
  }
}

let codePage;

function readConsoleCodePage() {
  // The code page does not change while the process runs, so ask only once.
  codePage ??= execFile(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'chcp'], { windowsHide: true, timeout: 5000, encoding: 'latin1' })
    .then(({ stdout }) => {
      // chcp prints a localized sentence, but the number is always its last digits.
      const match = /(\d+)\D*$/.exec(stdout);
      return match ? Number(match[1]) : null;
    })
    .catch(() => null);
  return codePage;
}

/**
 * Parses `pm2 jlist` output. PM2 sometimes prints notices such as
 * "[PM2] In-memory PM2 is out-of-date" before the JSON, so the parser looks for
 * the first line that starts a JSON array instead of parsing the whole output.
 */
export function parseJlist(stdout, excludedApps = []) {
  const text = String(stdout ?? '').trim();
  // PM2 prints `[]` for an empty list. No output at all is a failed read; taking
  // it as an empty list would report every app as removed.
  if (!text) throw new Error('PM2 returned no output instead of a JSON process list.');

  const raw = extractJsonArray(text);
  const excluded = new Set(excludedApps);

  return raw
    .filter((p) => p && typeof p.name === 'string' && !excluded.has(p.name))
    .map(({ pm_id, name, pid, pm2_env = {}, monit = {} }) => ({
      pm_id,
      name,
      pid: Number(pid) || 0,
      status: pm2_env.status || 'unknown',
      restarts: Number(pm2_env.restart_time) || 0,
      cpu: Number(monit.cpu) || 0,
      memory: roundMb(Number(monit.memory) || 0),
      uptimeStartedAt: Number(pm2_env.pm_uptime) || null,
      errLogPath: typeof pm2_env.pm_err_log_path === 'string' ? pm2_env.pm_err_log_path : null,
    }));
}

function extractJsonArray(text) {
  const end = text.lastIndexOf(']');
  let lastError;
  let offset = 0;

  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('[') && end > offset) {
      try {
        const parsed = JSON.parse(text.slice(offset, end + 1));
        if (Array.isArray(parsed)) return parsed;
      } catch (error) {
        lastError = error;
      }
    }
    offset += line.length + 1;
  }

  throw new Error(`PM2 returned no valid JSON process list${lastError ? `: ${lastError.message}` : '.'}`);
}

function roundMb(bytes) {
  return Number((bytes / 1024 / 1024).toFixed(2));
}
