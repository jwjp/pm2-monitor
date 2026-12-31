import fs from 'node:fs/promises';
import { writeJsonFile } from './json-file.js';

export function validSettings(v) {
  const finite = (n) => Number.isFinite(n) && n >= 0 && n <= 1e9;
  const obj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  return (
    obj(v) &&
    Object.keys(v).every((k) => ['cpu', 'memoryMb', 'samples', 'clearPercent', 'apps'].includes(k)) &&
    finite(v.cpu) &&
    finite(v.memoryMb) &&
    Number.isInteger(v.samples) &&
    v.samples >= 1 &&
    v.samples <= 10000 &&
    finite(v.clearPercent) &&
    v.clearPercent >= 1 &&
    v.clearPercent <= 100 &&
    obj(v.apps) &&
    Object.keys(v.apps).length <= 256 &&
    Object.entries(v.apps).every(
      ([app, r]) =>
        app.trim() &&
        app.length <= 200 &&
        obj(r) &&
        Object.keys(r).length &&
        Object.entries(r).every(([k, n]) => ['cpu', 'memoryMb'].includes(k) && finite(n)),
    )
  );
}

export async function createSettings(config, file, persist, send) {
  const read = () => ({
    ...config.thresholds,
    samples: config.resourceAlertSamples,
    clearPercent: config.resourceClearPercent,
    apps: Object.fromEntries(config.appThresholds),
  });
  let base = read();
  let entries = [];
  let busy = false;
  if (config.web.admin && persist) {
    try {
      entries = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot load settings history');
    }
    if (
      !Array.isArray(entries) ||
      !entries.every((e) => e && validSettings(e.values) && Number.isSafeInteger(e.id))
    )
      throw new Error('Invalid settings history');
  }
  const apply = () => {
    const v = entries.find((e) => e.action !== 'test')?.values ?? base;
    config.thresholds = { cpu: v.cpu, memoryMb: v.memoryMb };
    config.resourceAlertSamples = v.samples;
    config.resourceClearPercent = v.clearPercent;
    config.appThresholds = new Map(Object.entries(v.apps));
  };
  apply();
  const view = () => ({
    values: read(),
    base,
    entries,
    revision: entries[0]?.id ?? 0,
    channels: config.channels.map((c) => c.name),
    persistent: persist,
  });
  return {
    view,
    rebase() {
      base = read();
      apply();
    },
    async change(input, ip) {
      if (busy || input?.revision !== view().revision) return { error: 'Refresh settings before writing.' };
      if (
        typeof input.actor !== 'string' ||
        !/^[\p{L}\p{N}_.@ -]{1,80}$/u.test(input.actor) ||
        !input.actor.trim()
      )
        return { error: 'Operator name required.' };
      const { action, actor } = input;
      if (!['save', 'rollback', 'test', 'validate'].includes(action)) return { error: 'Unknown operation.' };
      const values =
        action === 'rollback'
          ? input.id === 0
            ? base
            : entries.find((e) => e.id === input.id)?.values
          : action === 'test'
            ? read()
            : input.values;
      if (!validSettings(values)) return { error: 'Invalid resource limits, samples or app overrides.' };
      if (action === 'validate') return { ok: true };
      if (action === 'test' && !view().channels.includes(input.channel)) return { error: 'Unknown channel.' };
      busy = true;
      try {
        const entry = {
          id: view().revision + 1,
          at: Date.now(),
          ip,
          actor,
          values,
          action,
          channel: action === 'test' ? input.channel : undefined,
        };
        const next = [entry, ...entries].slice(0, 50);
        if (persist) await writeJsonFile(file, JSON.stringify(next));
        entries = next;
        apply();
        if (action === 'test') {
          const ok = await send({
            title: 'Notification Test',
            app: 'pm2-monitor',
            only: input.channel,
            level: 'good',
            severity: 'danger',
            message: 'Admin channel check · ' + actor,
          });
          if (!ok) return { error: 'Delivery failed. Check monitor logs.' };
        }
        return view();
      } finally {
        busy = false;
      }
    },
  };
}
