import { DurableObject } from 'cloudflare:workers';
import { purgeCaches, storeGrind, validateGrind } from './ingest.ts';
import { STATE_FRESH_MS, computeStatus, localParts, remoteStartRefusal, toRow } from './logic.ts';
import type { GrindIn, PublicStatus } from './types.ts';

/**
 * CoffeeHub is the one live view of Abe's grinder.
 *
 * One grinder, so one object named "global": it holds the bridge socket, viewer
 * sockets, and the 2-hour expiry alarm. Hibernation keeps an idle socket cheap.
 * Remote start is a fail-closed state machine and ships with REMOTE_START_MODE=off.
 *
 * Messages on the socket are our bridge protocol, not the grinder's.
 */

interface HubState {
  lastCoffeeAt: number | null;
  today: { date: string; n: number };
  grinderState: PublicStatus['grinderState'];
  stateTs: number | null;
  loadCellG: number | null;
  pending: { nonce: string; action: 'start'; expiresAt: number; actor: string } | null;
  /** One hopper. Decaf vs regular is a flag, not a recipe slot. */
  hopper: { beanId?: string; isDecaf: boolean; setAt: number } | null;
}

const EMPTY: HubState = {
  lastCoffeeAt: null, today: { date: '', n: 0 }, grinderState: 'unknown', stateTs: null,
  loadCellG: null, pending: null, hopper: null,
};

type BridgeIn =
  | { t: 'hello'; version: string; mode: string }
  | { t: 'state'; ts: number; state: PublicStatus['grinderState']; loadCellG?: number; ddDum?: number; motorTempC?: number }
  | { t: 'grind'; grind: GrindIn }
  | { t: 'cmd_result'; id: string; ok: boolean; reason?: string; dryRun?: boolean };

export class CoffeeHub extends DurableObject<Env> {
  private resultWaiters = new Map<string, (r: { ok: boolean; reason?: string; dryRun?: boolean }) => void>();
  private tail: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  private async load(): Promise<HubState> {
    return { ...EMPTY, ...((await this.ctx.storage.get<HubState>('s')) ?? {}) };
  }
  private async save(s: HubState) { await this.ctx.storage.put('s', s); }

  private bridgeSockets() { return this.ctx.getWebSockets('bridge'); }
  /** The bridge process is connected. Grinder state is a separate, slow sample. */
  private bridgeOnline() {
    return this.bridgeSockets().length > 0;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get('upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const role = url.pathname === '/bridge/ws' ? 'bridge' : 'viewer';
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    if (role === 'bridge') {
      for (const old of this.bridgeSockets()) { try { old.close(1000, 'replaced'); } catch { /* already gone */ } }
    }
    this.ctx.acceptWebSocket(server, [role]);
    if (role === 'viewer') server.send(JSON.stringify({ t: 'status', status: await this.getStatus() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async getStatus(): Promise<PublicStatus> {
    const s = await this.load();
    const now = Date.now();
    const today = localParts(now, this.env.TZ).date;
    return computeStatus({
      now,
      windowMinutes: Number(this.env.WINDOW_MINUTES),
      lastCoffeeAt: s.lastCoffeeAt,
      grindsToday: s.today.date === today ? s.today.n : 0,
      grinderState: this.bridgeOnline() && s.stateTs != null && now - s.stateTs < STATE_FRESH_MS ? s.grinderState : 'unknown',
      bridgeOnline: this.bridgeOnline(),
    });
  }

  /** Persist a grind and, if it is new, update the live pill. Used by the socket and by backfill. */
  async acceptGrind(g0: GrindIn): Promise<{ ok: true; result: 'inserted' | 'merged' | 'duplicate' }> {
    const s = await this.load();
    const g: GrindIn = s.hopper && g0.source === 'local-wss'
      ? { ...g0, beanId: g0.beanId ?? s.hopper.beanId, decaf: g0.decaf ?? s.hopper.isDecaf }
      : g0;
    const stored = await storeGrind(this.env, g);
    if (stored.result !== 'duplicate') await purgeCaches(this.env, stored.localDate);
    if (stored.result === 'inserted') {
      const row = toRow(g, { tz: this.env.TZ, caffeineMgPerG: Number(this.env.CAFFEINE_MG_PER_G_DOSE) });
      const now = Date.now();
      const today = localParts(now, this.env.TZ).date;
      if (row.countsAsCoffee && row.localDate === today) {
        s.today = s.today.date === today ? { date: today, n: s.today.n + 1 } : { date: today, n: 1 };
      }
      if (row.countsAsCoffee && !row.isDecaf) s.lastCoffeeAt = Math.max(s.lastCoffeeAt ?? 0, row.endedAt);
      s.grinderState = 'idle';
      await this.save(s);
      await this.publish(now);
      console.log(JSON.stringify({ message: 'grind stored', id: g.id, source: g.source, localDate: stored.localDate, decaf: row.isDecaf }));
    }
    return { ok: true, result: stored.result };
  }

  async arm(actor: string) {
    const mode = this.env.REMOTE_START_MODE;
    if (mode === 'off') return { ok: false as const, reason: 'remote start is switched off' };
    const s = await this.load();
    const now = Date.now();
    if (!this.bridgeOnline()) return { ok: false as const, reason: 'bridge is offline' };
    const ttl = Number(this.env.REMOTE_START_TTL_S) * 1000;
    const nonce = crypto.randomUUID();
    s.pending = { nonce, action: 'start', expiresAt: now + ttl, actor };
    await this.save(s);
    await this.audit(nonce, 'start', 'armed', actor);
    this.sendBridge({ t: 'fast_state', seconds: Math.ceil(ttl / 1000) + 5 });
    return { ok: true as const, nonce, mode, expiresInS: Math.round(ttl / 1000), next: 'POST /control/confirm with this nonce after checking the portafilter' };
  }

  async confirm(nonce: string, actor: string) {
    const s = await this.load();
    const now = Date.now();
    const p = s.pending;
    s.pending = null;
    await this.save(s);
    if (this.env.REMOTE_START_MODE === 'off') return { ok: false as const, reason: 'remote start is switched off' };
    if (!p || p.nonce !== nonce) return { ok: false as const, reason: 'unknown or already-used nonce' };
    if (now > p.expiresAt) { await this.audit(nonce, 'start', 'expired', actor); return { ok: false as const, reason: 'confirmation window expired' }; }
    if (p.actor !== actor) { await this.audit(nonce, 'start', 'refused', actor, 'different caller than arm'); return { ok: false as const, reason: 'caller mismatch' }; }

    const refusal = remoteStartRefusal({
      mode: this.env.REMOTE_START_MODE,
      bridgeOnline: this.bridgeOnline(),
      grinderState: s.grinderState,
      stateAgeMs: s.stateTs == null ? null : now - s.stateTs,
      loadCellG: s.loadCellG,
      requirePortafilterWeight: this.env.REQUIRE_PORTAFILTER_WEIGHT === 'true',
      minPortafilterG: Number(this.env.MIN_PORTAFILTER_G),
      nowHour: localParts(now, this.env.TZ).hour,
    });
    if (refusal) { await this.audit(nonce, 'start', 'refused', actor, refusal); return { ok: false as const, reason: refusal }; }

    const mode = this.env.REMOTE_START_MODE;
    await this.audit(nonce, 'start', 'sent', actor, mode);
    const result = new Promise<{ ok: boolean; reason?: string; dryRun?: boolean }>((resolve) => {
      this.resultWaiters.set(nonce, resolve);
      setTimeout(() => { if (this.resultWaiters.delete(nonce)) resolve({ ok: false, reason: 'bridge did not answer in 8 s' }); }, 8_000);
    });
    const sent = this.sendBridge({
      t: 'cmd', id: nonce, action: 'start', mode,
      expiresAt: now + 10_000,
      maxGrindS: Number(this.env.REMOTE_START_MAX_GRIND_S),
      requirePortafilterWeight: this.env.REQUIRE_PORTAFILTER_WEIGHT === 'true',
      minPortafilterG: Number(this.env.MIN_PORTAFILTER_G),
    });
    if (!sent) { this.resultWaiters.delete(nonce); return { ok: false as const, reason: 'bridge socket is gone' }; }
    const r = await result;
    await this.audit(nonce, 'start', 'result', actor, JSON.stringify(r));
    return { ...r, mode };
  }

  async setHopper(actor: string, h: { beanId?: string; isDecaf: boolean }) {
    const s = await this.load();
    s.hopper = { beanId: h.beanId?.slice(0, 80), isDecaf: h.isDecaf, setAt: Date.now() };
    await this.save(s);
    await this.audit(crypto.randomUUID(), 'hopper', 'result', actor, JSON.stringify(s.hopper));
    return { ok: true as const, hopper: s.hopper };
  }

  /** Stop is part of the remote-start machine. While that machine is off, nothing is sent to the grinder. */
  async stop(actor: string) {
    if (this.env.REMOTE_START_MODE === 'off') return { ok: false as const, reason: 'remote start is switched off' };
    const id = crypto.randomUUID();
    const sent = this.sendBridge({ t: 'cmd', id, action: 'stop', mode: 'live', expiresAt: Date.now() + 10_000 });
    await this.audit(id, 'stop', sent ? 'sent' : 'refused', actor);
    return { ok: sent, reason: sent ? undefined : 'bridge offline' };
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const job = this.tail.then(() => this.handleBridgeMessage(ws, raw));
    this.tail = job.then(() => undefined, () => undefined);
    await job;
  }

  private async handleBridgeMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== 'string') return;
    if (!this.ctx.getTags(ws).includes('bridge')) return;
    let m: BridgeIn;
    try { m = JSON.parse(raw) as BridgeIn; } catch { return; }
    const now = Date.now();
    const s = await this.load();

    if (m.t === 'hello') {
      await this.logEvent(now, 'online', { version: m.version, mode: m.mode });
    } else if (m.t === 'state') {
      const changed = s.grinderState !== m.state;
      s.grinderState = m.state;
      s.stateTs = now;
      s.loadCellG = m.loadCellG ?? null;
      await this.save(s);
      if (changed) await this.publish(now);
    } else if (m.t === 'grind') {
      const grind = validateGrind(m.grind);
      if (!grind) {
        console.error(JSON.stringify({ message: 'rejected grind' }));
        return;
      }
      await this.acceptGrind(grind);
    } else if (m.t === 'cmd_result') {
      this.resultWaiters.get(m.id)?.({ ok: m.ok, reason: m.reason, dryRun: m.dryRun });
      this.resultWaiters.delete(m.id);
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    const bridge = this.ctx.getTags(ws).includes('bridge');
    if (bridge) await this.logEvent(Date.now(), 'offline', `bridge socket closed ${code}`);
    const closeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
    try { ws.close(closeCode, 'bye'); } catch { /* already closed */ }
    if (bridge) await this.publish(Date.now());
  }

  async alarm() {
    await this.publish(Date.now());
  }

  private async publish(now: number) {
    const status = await this.getStatus();
    const body = JSON.stringify({ t: 'status', status });
    for (const v of this.ctx.getWebSockets('viewer')) { try { v.send(body); } catch { /* viewer gone */ } }
    try {
      await this.env.CACHE.put('status:v1', JSON.stringify(status), { expirationTtl: 86_400 });
    } catch (e) {
      console.error(JSON.stringify({ message: 'status cache put failed', error: e instanceof Error ? e.message : String(e) }));
    }
    if (status.expiresAt && status.expiresAt > now) await this.ctx.storage.setAlarm(status.expiresAt + 500);
  }

  private sendBridge(msg: unknown): boolean {
    const socks = this.bridgeSockets();
    if (!socks.length) return false;
    try { socks[0].send(JSON.stringify(msg)); return true; } catch { return false; }
  }

  private async logEvent(ts: number, kind: string, detail: unknown) {
    try {
      await this.env.DB.prepare('INSERT INTO grinder_events (ts, kind, detail) VALUES (?, ?, ?)')
        .bind(ts, kind, typeof detail === 'string' ? detail : JSON.stringify(detail)).run();
    } catch (e) {
      console.error(JSON.stringify({ message: 'grinder event log failed', kind, error: e instanceof Error ? e.message : String(e) }));
    }
  }

  private async audit(id: string, action: string, stage: string, actor: string, detail?: string) {
    await this.env.DB.prepare('INSERT OR REPLACE INTO commands (id, ts, action, stage, mode, actor, detail) VALUES (?,?,?,?,?,?,?)')
      .bind(`${id}:${stage}`, Date.now(), action, stage, this.env.REMOTE_START_MODE, actor, detail ?? null).run();
  }
}
