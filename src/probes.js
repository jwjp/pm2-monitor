import { statfs } from 'node:fs/promises';
import axios from 'axios';

// Only operator-configured destinations are contacted. Never forward a token
// through a redirect, or surface a request URL, response body or error text.
async function request(url, timeout, token, summary = false) {
  return axios.get(url, {
    signal: AbortSignal.timeout(timeout),
    maxRedirects: 0,
    proxy: false,
    headers: token ? { Authorization: 'Bearer ' + token } : {},
    responseType: summary ? 'json' : 'stream',
    maxContentLength: 16384,
    validateStatus: () => true,
  });
}

export async function checkHttp(url, timeout) {
  const start = performance.now();
  try {
    const { status, data } = await request(url, timeout);
    data.destroy();
    return { ok: status >= 200 && status < 300, detail: 'HTTP ' + status, ms: Math.round(performance.now() - start) };
  } catch {
    return { ok: false, detail: 'Connection failed or timed out', ms: Math.round(performance.now() - start) };
  }
}

export async function readDisk(path) {
  try {
    const { blocks, bavail } = await statfs(path, { bigint: true });
    if (blocks <= 0n) return null;
    return Number(bavail * 10000n / blocks) / 100;
  } catch {
    return null;
  }
}

export function createFleetReader(peers) {
  let cached;
  let expires = 0;
  async function read([name, { url, token }]) {
    try {
      const { status, data } = await request(new URL('/overview', url).href, 4000, token, true);
      const { ready, online, total, problems, lastCycleAt } = data;
      if (status === 200 && typeof ready === 'boolean' &&
          [online, total, problems].every((n) => Number.isSafeInteger(n) && n >= 0) &&
          (lastCycleAt === null || (typeof lastCycleAt === 'string' && Number.isFinite(Date.parse(lastCycleAt))))) {
        const usage = Object.fromEntries(['cpu','memory'].filter(k => Number.isFinite(data[k])).map(k => [k,data[k]]));
        return { name, ready, online, total, problems, lastCycleAt, ...usage };
      }
    } catch {
      // One unavailable peer should never hide the others.
    }
    return { name, ready: null };
  }

  return () => {
    if (!cached || Date.now() >= expires) {
      expires = Date.now() + 15000;
      cached = Promise.all([...peers].map(read));
    }
    return cached;
  };
}
