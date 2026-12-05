import type { GrindIn } from './types.ts';

/**
 * Mahlkönig Sync (sync.mahlkoenig.com). Unofficial. Shapes follow the Home
 * Assistant client (ressl/mahlkoenig-e64-ws sync_api.py, analytics.py, const.py).
 * Fields marked in comments as unconfirmed are read if present and not required.
 */

export const SYNC_ORIGIN = 'https://sync.mahlkoenig.com';
export const AUTH_PATH = '/api/security-service/auth/token';
export const GRIND_EVENTS_PATH = '/api/admin-service/event/grind-event/query';
export const LATEST_GRIND_PATH = '/api/device-service/grind-event/latest';
export const QUICK_STATS_PATH = '/api/admin-service/stats/store/quick-stats';
export const DEVICES_PATH = '/api/admin-service/device/query';

/** HA caches the login for 480s because the token lives about 600s. `expires_in` is not read by that client. */
export const TOKEN_TTL_S = 480;
const TOKEN_KEY = 'sync:access-token';
const TOKEN_KEYS = ['access_token', 'accessToken', 'token', 'id_token', 'jwt'] as const;

export interface SyncToken {
  token: string;
  expiresAt: number;
}

export interface SyncKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete?(key: string): Promise<void>;
}

export function parseSyncTime(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  const hasZone = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed);
  const ms = Date.parse(hasZone ? trimmed : `${trimmed}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/** deviceDate, then cloudDate. The HA summary prefers cloudDate; Abe asked for the device clock first. */
export function eventTimeMs(event: Record<string, unknown>): number | null {
  return parseSyncTime(event.deviceDate) ?? parseSyncTime(event.cloudDate);
}

export function readCachedToken(raw: string | null, now: number): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SyncToken>;
    if (typeof parsed.token !== 'string' || !parsed.token) return null;
    if (typeof parsed.expiresAt !== 'number' || parsed.expiresAt <= now + 30_000) return null;
    return parsed.token;
  } catch {
    return null;
  }
}

export function tokenRecord(token: string, now: number, ttlSec = TOKEN_TTL_S): { json: string; expirationTtl: number } {
  const ttl = Math.max(60, Math.floor(ttlSec));
  return {
    json: JSON.stringify({ token, expiresAt: now + ttl * 1000 } satisfies SyncToken),
    expirationTtl: ttl,
  };
}

export async function loadToken(kv: SyncKv, now: number): Promise<string | null> {
  return readCachedToken(await kv.get(TOKEN_KEY), now);
}

export async function saveToken(kv: SyncKv, token: string, now: number, ttlSec = TOKEN_TTL_S): Promise<void> {
  const rec = tokenRecord(token, now, ttlSec);
  await kv.put(TOKEN_KEY, rec.json, { expirationTtl: rec.expirationTtl });
}

export async function clearToken(kv: SyncKv): Promise<void> {
  await kv.delete?.(TOKEN_KEY);
}

/** Drop events we have already queued or stored. D1 is the real idempotency key (`eventUuid`). */
export function unseenByUuid<T extends { eventUuid?: unknown }>(events: T[], seen: ReadonlySet<string>): T[] {
  const out: T[] = [];
  const local = new Set(seen);
  for (const event of events) {
    const id = typeof event.eventUuid === 'string' ? event.eventUuid.trim() : '';
    if (id.length < 4 || local.has(id)) continue;
    local.add(id);
    out.push(event);
  }
  return out;
}

/**
 * quick-stats `totalGrinds` is a store counter, not a list of coffees.
 * A gap means the 2-day query may be short, so the caller fetches a wider window once.
 */
export function needsWiderLookback(totalGrinds: number | null, storedSyncCount: number, fetched: number): boolean {
  if (totalGrinds == null || !Number.isFinite(totalGrinds)) return false;
  return totalGrinds > storedSyncCount + fetched;
}

const UNCONFIRMED_TEXT_KEYS = ['recipeName', 'beanName', 'name', 'bean'] as const;

/** No Sync field is documented as decaf. A boolean `decaf`/`isDecaf`, or "decaf" in a name, is used when present. */
export function decafFromEvent(event: Record<string, unknown>): { decaf: boolean; known: boolean } {
  const payload = payloadOf(event);
  for (const bag of [event, payload]) {
    for (const key of ['decaf', 'isDecaf'] as const) {
      if (typeof bag[key] === 'boolean') return { decaf: bag[key] as boolean, known: true };
    }
  }
  const texts: unknown[] = [];
  for (const bag of [event, payload]) {
    for (const key of ['recipeType', 'recipeMode', 'filterType', ...UNCONFIRMED_TEXT_KEYS]) {
      texts.push(bag[key]);
    }
  }
  for (const text of texts) {
    if (typeof text === 'string' && /decaf/i.test(text)) return { decaf: true, known: true };
  }
  return { decaf: false, known: false };
}

function payloadOf(event: Record<string, unknown>): Record<string, unknown> {
  return event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {};
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && !Number.isNaN(value) ? value : undefined;
}

/** Map one GrindEvent into our grind row. `dddActual` is µm in the HA client; `dd_dum` is 0.1 µm. */
export function grindFromEvent(event: Record<string, unknown>): GrindIn | null {
  const id = typeof event.eventUuid === 'string' ? event.eventUuid.trim() : '';
  const endedAt = eventTimeMs(event);
  if (id.length < 4 || id.length > 80 || endedAt == null) return null;
  const payload = payloadOf(event);
  const ddd = num(payload.dddActual);
  const { decaf, known } = decafFromEvent(event);
  const bean = typeof payload.beanName === 'string' ? payload.beanName
    : typeof payload.bean === 'string' ? payload.bean : undefined;
  return {
    id,
    source: 'sync-cloud',
    endedAt,
    successful: typeof payload.successful === 'boolean' ? payload.successful : undefined,
    doseMg: num(payload.weightActual),
    doseTargetMg: num(payload.weightRecipe),
    grindMs: num(payload.durationActual),
    grindTargetMs: num(payload.durationRecipe),
    ddDum: ddd == null ? undefined : Math.round(ddd * 10),
    ddTargetUm: num(payload.dddRecipe),
    beanId: bean?.slice(0, 80),
    decaf,
    cloudUuid: id,
    raw: {
      decafNote: known ? undefined : 'no recipe or bean decaf flag on the Sync event; treated as regular',
      deviceDate: event.deviceDate ?? null,
      cloudDate: event.cloudDate ?? null,
      recipeMode: payload.recipeMode ?? null,
      recipeType: payload.recipeType ?? null,
      filterType: payload.filterType ?? null,
      recipeIndex: payload.recipeIndex ?? null,
      cloudRecipeId: payload.cloudRecipeId ?? null,
    },
  };
}

export function pickDevice(
  devices: Record<string, unknown>[],
  wantId: string,
  wantSerial: string,
): Record<string, unknown> | null {
  if (wantId) return devices.find((d) => String(d.deviceId ?? '') === wantId) ?? { deviceId: wantId };
  if (wantSerial) {
    const bySerial = devices.find((d) => String(d.serial ?? '') === wantSerial);
    if (bySerial) return bySerial;
  }
  return devices.find((d) => String(d.type ?? '').toUpperCase().includes('E64')) ?? devices[0] ?? null;
}

export function extractToken(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const bag = body as Record<string, unknown>;
  for (const key of TOKEN_KEYS) {
    const value = bag[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

export function itemsOf(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) return body.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');
  if (!body || typeof body !== 'object') return [];
  const items = (body as Record<string, unknown>).items;
  if (!Array.isArray(items)) return [];
  return items.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');
}

export function totalGrindsOf(body: unknown, storeId: number | null): number | null {
  const rows = itemsOf(body);
  const row = (storeId == null ? rows[0] : rows.find((r) => r.storeId === storeId) ?? rows[0]) as Record<string, unknown> | undefined;
  const n = num(row?.totalGrinds);
  return n == null ? null : n;
}

interface SyncEnv {
  CACHE: SyncKv;
  DB: D1Database;
  GRIND_QUEUE: Queue<{ kind: 'grind'; grind: GrindIn }>;
  SYNC_EMAIL?: string;
  SYNC_PASSWORD?: string;
  SYNC_DEVICE_ID?: string;
  SYNC_DEVICE_SERIAL?: string;
}

export async function pollSync(env: SyncEnv, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<{ queued: number; note: string }> {
  const email = env.SYNC_EMAIL?.trim() ?? '';
  const password = env.SYNC_PASSWORD ?? '';
  if (!email || !password) return { queued: 0, note: 'missing SYNC_EMAIL or SYNC_PASSWORD' };

  let token = await tokenFor(env.CACHE, email, password, fetchImpl, now, false);
  try {
    return await pull(env, token, fetchImpl, now);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('401')) throw err;
    await clearToken(env.CACHE);
    token = await tokenFor(env.CACHE, email, password, fetchImpl, now, true);
    return await pull(env, token, fetchImpl, now);
  }
}

async function pull(env: SyncEnv, token: string, fetchImpl: typeof fetch, now: number): Promise<{ queued: number; note: string }> {
  const device = await resolveDevice(token, env.SYNC_DEVICE_ID?.trim() ?? '', env.SYNC_DEVICE_SERIAL?.trim() ?? '', fetchImpl);
  const deviceId = String(device.deviceId ?? '');
  const storeId = typeof device.storeId === 'number' ? device.storeId : null;

  let events = await grindEvents(token, deviceId, 2, fetchImpl, now);
  const total = await quickStatsTotal(token, storeId, fetchImpl);
  const stored = await syncCount(env);
  if (needsWiderLookback(total, stored, events.length)) {
    events = await grindEvents(token, deviceId, 14, fetchImpl, now);
  }
  const grinds = unseenByUuid(events, new Set()).map(grindFromEvent).filter((g): g is GrindIn => g != null);
  const unique = new Map<string, GrindIn>();
  for (const grind of grinds) unique.set(grind.id, grind);
  const batch = [...unique.values()];
  for (let i = 0; i < batch.length; i += 100) {
    await env.GRIND_QUEUE.sendBatch(batch.slice(i, i + 100).map((grind) => ({ body: { kind: 'grind' as const, grind } })));
  }
  const note = total == null ? 'quick-stats unavailable' : `quick-stats totalGrinds=${total} stored=${stored} fetched=${events.length}`;
  return { queued: batch.length, note };
}

async function tokenFor(kv: SyncKv, email: string, password: string, fetchImpl: typeof fetch, now: number, force: boolean): Promise<string> {
  if (!force) {
    const cached = await loadToken(kv, now);
    if (cached) return cached;
  }
  const token = await login(email, password, fetchImpl);
  await saveToken(kv, token, now);
  return token;
}

async function login(email: string, password: string, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(`${SYNC_ORIGIN}${AUTH_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ username: email, password, grant_type: 'password' }),
  });
  if (!res.ok) throw new Error(`sync http ${res.status} ${AUTH_PATH}`);
  const token = extractToken(await res.json());
  if (!token) throw new Error(`sync login returned no token ${AUTH_PATH}`);
  return token;
}

async function resolveDevice(token: string, wantId: string, wantSerial: string, fetchImpl: typeof fetch): Promise<Record<string, unknown>> {
  if (wantId && !wantSerial) return { deviceId: wantId };
  try {
    const body = await authed(token, 'POST', DEVICES_PATH, {
      pager: { firstResult: 0, pageSize: 50 },
      loadStatus: true,
      loadStore: true,
      loadBindings: true,
    }, fetchImpl);
    const picked = pickDevice(itemsOf(body), wantId, wantSerial);
    if (picked) return picked;
  } catch (err) {
    if (wantId) return { deviceId: wantId };
    throw err;
  }
  if (wantId) return { deviceId: wantId };
  throw new Error('sync device not found');
}

async function grindEvents(token: string, deviceId: string, lookbackDays: number, fetchImpl: typeof fetch, now: number): Promise<Record<string, unknown>[]> {
  const from = new Date(now - lookbackDays * 86_400_000).toISOString().replace(/\.\d{3}Z$/, '.000Z');
  const body: Record<string, unknown> = {
    pager: { firstResult: 0, pageSize: 50 },
    orderBy: 'cloudDate',
    orderDir: 'DESC',
    cloudDateRange: { from, to: null },
    loadDevice: true,
  };
  if (deviceId) body.deviceId = deviceId;
  try {
    const data = await authed(token, 'POST', GRIND_EVENTS_PATH, body, fetchImpl);
    return itemsOf(data);
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    // Home accounts often get 403 on the admin list. HA then uses device-service latest.
    if (!deviceId || !/sync http (403|404) /.test(message)) throw err;
  }
  const latest = await authed(token, 'GET', `${LATEST_GRIND_PATH}?deviceId=${encodeURIComponent(deviceId)}`, undefined, fetchImpl);
  if (latest && typeof latest === 'object' && typeof (latest as Record<string, unknown>).eventUuid === 'string') {
    return [latest as Record<string, unknown>];
  }
  return [];
}

async function quickStatsTotal(token: string, storeId: number | null, fetchImpl: typeof fetch): Promise<number | null> {
  try {
    const body: Record<string, unknown> = { pager: { firstResult: 0, pageSize: 25 } };
    if (storeId != null) body.storeIds = [storeId];
    const data = await authed(token, 'POST', QUICK_STATS_PATH, body, fetchImpl);
    return totalGrindsOf(data, storeId);
  } catch {
    return null;
  }
}

async function syncCount(env: SyncEnv): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM grinds WHERE source = 'sync-cloud'`).first<{ n: number }>();
  return row?.n ?? 0;
}

async function authed(token: string, method: string, path: string, jsonBody: unknown, fetchImpl: typeof fetch): Promise<unknown> {
  const url = path.startsWith('http') ? path : `${SYNC_ORIGIN}${path}`;
  const route = path.split('?')[0];
  let last = 'sync network';
  for (let attempt = 0; attempt < 3; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(jsonBody === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: jsonBody === undefined ? undefined : JSON.stringify(jsonBody),
      });
    } catch {
      last = `sync network ${route}`;
      if (attempt < 2) await delay(200 * 2 ** attempt);
      continue;
    }
    if (res.status >= 500 && attempt < 2) {
      await delay(200 * 2 ** attempt);
      continue;
    }
    if (!res.ok) throw new Error(`sync http ${res.status} ${route}`);
    const text = await res.text();
    if (!text.trim()) return null;
    return JSON.parse(text) as unknown;
  }
  throw new Error(last);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
