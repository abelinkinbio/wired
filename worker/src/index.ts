import { verifyAccess } from './access.ts';
import { CoffeeHub } from './hub.ts';
import { validateGrind } from './ingest.ts';
import { cachedStatus, localParts } from './logic.ts';
import { pollSync } from './sync.ts';
import type { GrindMessage, PublicStatus } from './types.ts';

export { CoffeeHub };

const json = (v: unknown, status = 200, extra: HeadersInit = {}) =>
  new Response(JSON.stringify(v), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extra },
  });

const hub = (env: Env) => env.HUB.getByName('global');

const PUBLIC = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const p = canonical(url.pathname);

    if (request.method === 'OPTIONS' && p.startsWith('/api/')) return new Response(null, { status: 204, headers: PUBLIC });
    if (p === '/' || p === '/api') {
      return json({ name: 'is-abe-caffeinated', status: '/api/status', heatmap: '/api/heatmap' });
    }
    if (p.startsWith('/api/')) return publicApi(request, env, url, p);

    if (p.startsWith('/bridge/')) {
      const who = await verifyAccess(request, env, env.ACCESS_AUD_BRIDGE, env.BRIDGE_CLIENT_ID, true);
      if (!who) return json({ error: 'unauthorised' }, 401);
      if (p === '/bridge/ws') return hub(env).fetch(request);
      if (p === '/bridge/backfill' && request.method === 'POST') return backfill(request, env);
      return json({ error: 'not found' }, 404);
    }

    if (p.startsWith('/control/')) {
      const who = await verifyAccess(request, env, env.ACCESS_AUD_CONTROL, env.CONTROL_CLIENT_ID);
      if (!who) return json({ error: 'unauthorised' }, 401);
      if (request.method !== 'POST' && p !== '/control/status') return json({ error: 'post only' }, 405);
      if (p === '/control/status') return json({ mode: env.REMOTE_START_MODE, status: await hub(env).getStatus() });
      if (p === '/control/arm') return respond(await hub(env).arm(who.who));
      if (p === '/control/stop') return respond(await hub(env).stop(who.who));
      if (p === '/control/confirm') {
        const b = (await request.json().catch(() => null)) as { nonce?: string } | null;
        if (!b?.nonce) return json({ error: 'nonce required' }, 400);
        return respond(await hub(env).confirm(b.nonce, who.who));
      }
      if (p === '/control/hopper') {
        const b = (await request.json().catch(() => null)) as { beanId?: string; decaf?: boolean } | null;
        if (typeof b?.decaf !== 'boolean') return json({ error: 'decaf (boolean) required' }, 400);
        return respond(await hub(env).setHopper(who.who, { beanId: b.beanId, isDecaf: b.decaf }));
      }
      return json({ error: 'not found' }, 404);
    }

    return json({ error: 'not found' }, 404);
  },

  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(pollSync(env).then(
      (result) => console.log(JSON.stringify({ message: 'sync poll', queued: result.queued, note: result.note })),
      (err: unknown) => console.error(JSON.stringify({ message: 'sync poll failed', error: err instanceof Error ? err.message : 'error' })),
    ));
  },

  async queue(batch, env): Promise<void> {
    for (const msg of batch.messages) {
      try {
        const grind = validateGrind(msg.body.grind);
        if (grind) await hub(env).acceptGrind(grind);
        msg.ack();
      } catch (err) {
        console.error(JSON.stringify({
          message: 'grind store failed',
          id: msg.body?.grind?.id,
          error: err instanceof Error ? err.message : 'error',
        }));
        msg.retry({ delaySeconds: 30 });
      }
    }
  },
} satisfies ExportedHandler<Env, GrindMessage>;

function canonical(p: string): string {
  if (p === '/api/coffee/status') return '/api/status';
  if (p === '/api/coffee/heatmap') return '/api/heatmap';
  if (p === '/api/coffee/live') return '/api/live';
  return p;
}

function respond(r: { ok: boolean; reason?: string }) {
  return json(r, r.ok ? 200 : 409);
}

async function backfill(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { grinds?: unknown[] } | null;
  const incoming = body?.grinds ?? [];
  if (incoming.length > 200) return json({ error: 'at most 200 grinds per request' }, 400);
  let stored = 0;
  let rejected = 0;
  for (const item of incoming) {
    const grind = validateGrind(item);
    if (!grind) { rejected += 1; continue; }
    await hub(env).acceptGrind(grind);
    stored += 1;
  }
  return json({ stored, rejected });
}

async function publicApi(request: Request, env: Env, url: URL, p: string): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'get only' }, 405);

  if (p === '/api/live') {
    if (request.headers.get('upgrade') !== 'websocket') return json({ error: 'websocket only' }, 426);
    return hub(env).fetch(new Request(new URL('/viewer/ws', url), request));
  }

  if (p === '/api/status') {
    const now = Date.now();
    const cached = await env.CACHE.get<PublicStatus>('status:v1', 'json');
    const status = cached ? cachedStatus(cached, now, env.TZ) : null;
    const body = status ?? await hub(env).getStatus();
    return json(body, 200, { ...PUBLIC, 'cache-control': 'public, max-age=15' });
  }

  if (p === '/api/heatmap') {
    const fallbackYear = Number(localParts(Date.now(), env.TZ).date.slice(0, 4));
    const year = Number(url.searchParams.get('year') ?? fallbackYear);
    if (!Number.isInteger(year) || year < 2020 || year > 2100) return json({ error: 'bad year' }, 400);
    const key = `heatmap:${year}`;
    const hit = await env.CACHE.get(key);
    if (hit) return new Response(hit, { headers: { ...PUBLIC, 'cache-control': 'public, max-age=300' } });
    const { results } = await env.DB.prepare(
      `SELECT local_date AS d, coffees AS n, decaf FROM v_daily WHERE local_date BETWEEN ? AND ? ORDER BY local_date`,
    ).bind(`${year}-01-01`, `${year}-12-31`).all<{ d: string; n: number; decaf: number }>();
    const payload = JSON.stringify({
      year,
      tz: env.TZ,
      days: results,
      total: results.reduce((a, r) => a + r.n, 0),
    });
    await env.CACHE.put(key, payload, { expirationTtl: 300 });
    return new Response(payload, { headers: { ...PUBLIC, 'cache-control': 'public, max-age=300' } });
  }

  return json({ error: 'not found' }, 404);
}
