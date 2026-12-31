import { timingSafeEqual, createHash } from 'node:crypto';

function equal(a, b) {
  const hash = (s) => createHash('sha256').update(s).digest();
  return timingSafeEqual(hash(a), hash(b));
}

export function createHub(agents, now = Date.now) {
  const peers = new Map(Object.entries(agents ?? {}));
  const rows = new Map();
  const started = now();
  function status() {
    return [...peers].map(([name, policy]) => {
      const r = rows.get(name);
      const lost = now() - (r?.received ?? started) > (policy.timeoutSeconds ?? 180) * 1000;
      return {
        name,
        group: policy.group ?? '',
        tags: policy.tags ?? [],
        ...r,
        ready: lost ? null : (r?.ready ?? null),
        lost,
      };
    });
  }
  return {
    authorized(name, bearer) {
      const p = peers.get(name);
      return !!p && equal('Bearer ' + p.key, bearer ?? '');
    },
    ingest(name, input) {
      if (
        !peers.has(name) ||
        !input ||
        typeof input.ready !== 'boolean' ||
        !Number.isSafeInteger(input.at) ||
        Math.abs(input.at - now()) > 120000 ||
        input.at <= (rows.get(name)?.at ?? 0)
      )
        return false;
      const { at, ready, total, online, cpu, memory, problems, incidents } = input;
      if (
        ![total, online, problems].every((v) => Number.isSafeInteger(v) && v >= 0) ||
        online > total ||
        ![cpu, memory].every((v) => v === null || (Number.isFinite(v) && v >= 0)) ||
        !Array.isArray(incidents) ||
        incidents.length > 50
      )
        return false;
      const events = [];
      for (const r of incidents) {
        if (
          typeof r?.id !== 'string' ||
          typeof r.app !== 'string' ||
          r.id.length > 100 ||
          r.app.length > 200 ||
          !Number.isSafeInteger(r.start) ||
          (r.end != null && !Number.isSafeInteger(r.end))
        )
          return false;
        events.push({ id: r.id, app: r.app, start: r.start, end: r.end ?? null });
      }
      const old = rows.get(name)?.incidents ?? [];
      const merged = new Map([...events, ...old].reverse().map((e) => [e.id, e]));
      rows.set(name, {
        at,
        received: now(),
        ready,
        total,
        online,
        cpu,
        memory,
        problems,
        lastCycleAt: new Date(at).toISOString(),
        incidents: [...merged.values()].sort((a, b) => b.start - a.start).slice(0, 100),
      });
      return true;
    },
    status,
    save: () => [...rows],
    restore(list) {
      if (Array.isArray(list))
        for (const entry of list) {
          if (
            Array.isArray(entry) &&
            peers.has(entry[0]) &&
            Array.isArray(entry[1]?.incidents) &&
            Number.isFinite(entry[1].received)
          )
            rows.set(entry[0], entry[1]);
        }
    },
  };
}

export async function pushAgent(agent, processes, incidents, problems, at, ready = true) {
  const totals = (field) => {
    const samples = processes.map((p) => p[field]).filter(Number.isFinite);
    return samples.length ? samples.reduce((a, b) => a + b, 0) : null;
  };
  const response = await fetch(new URL('/agent/' + encodeURIComponent(agent.name), agent.url), {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
    headers: { Authorization: 'Bearer ' + agent.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      at,
      ready,
      total: processes.length,
      online: processes.filter((p) => p.status === 'online').length,
      cpu: totals('cpu'),
      memory: totals('memory'),
      problems,
      incidents: incidents.slice(0, 50).map(({ id, app, start, end }) => ({ id, app, start, end })),
    }),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error('Hub rejected report');
}
