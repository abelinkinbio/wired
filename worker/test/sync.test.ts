import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TOKEN_TTL_S, decafFromEvent, eventTimeMs, grindFromEvent, loadToken, needsWiderLookback,
  pollSync, readCachedToken, saveToken, tokenRecord, unseenByUuid,
} from '../src/sync.ts';

const DEVICE = '2026-12-05T08:00:00.000Z';
const CLOUD = '2026-12-05T08:04:00.000Z';
const DEVICE_MS = Date.parse(DEVICE);

function event(over: Record<string, unknown> = {}) {
  return {
    eventUuid: '11111111-1111-4111-8111-111111111111',
    deviceDate: DEVICE,
    cloudDate: CLOUD,
    payload: { weightActual: 18000, weightRecipe: 18000, durationActual: 9000, dddActual: 95, dddRecipe: 96, successful: true },
    ...over,
  };
}

test('deviceDate wins, cloudDate is the fallback', () => {
  assert.equal(eventTimeMs(event()), DEVICE_MS);
  assert.equal(eventTimeMs(event({ deviceDate: 'not-a-date' })), Date.parse(CLOUD));
  assert.equal(eventTimeMs(event({ deviceDate: null, cloudDate: CLOUD })), Date.parse(CLOUD));
  assert.equal(eventTimeMs({ eventUuid: 'x' }), null);
  const grind = grindFromEvent(event());
  assert.ok(grind);
  assert.equal(grind.endedAt, DEVICE_MS);
  assert.equal(grind.doseMg, 18000);
  assert.equal(grind.grindMs, 9000);
  assert.equal(grind.ddDum, 950);
  assert.equal(grind.ddTargetUm, 96);
  assert.equal(grind.id, event().eventUuid);
  assert.equal(grind.source, 'sync-cloud');
});

test('duplicate eventUuid values collapse, and a missing id is dropped', () => {
  const a = event();
  const b = event({ cloudDate: '2026-12-05T09:00:00.000Z' });
  const kept = unseenByUuid([a, b, { eventUuid: 'no' }, { foo: 1 }], new Set([a.eventUuid]));
  assert.equal(kept.length, 0);
  const fresh = unseenByUuid([a, b, event({ eventUuid: '22222222-2222-4222-8222-222222222222' })], new Set());
  assert.equal(fresh.length, 2);
  assert.equal(fresh[0].eventUuid, a.eventUuid);
});

test('an event with no decaf flag is regular and says so', () => {
  const plain = decafFromEvent(event());
  assert.deepEqual(plain, { decaf: false, known: false });
  const grind = grindFromEvent(event());
  assert.equal(grind?.decaf, false);
  assert.match(JSON.stringify(grind?.raw), /treated as regular/);
  assert.equal(decafFromEvent(event({ payload: { recipeName: 'House Decaf' } })).decaf, true);
  assert.equal(decafFromEvent(event({ decaf: true })).decaf, true);
});

test('a cached token is reused until it is near expiry', async () => {
  const now = 1_700_000_000_000;
  assert.equal(readCachedToken(null, now), null);
  assert.equal(readCachedToken(JSON.stringify({ token: 'abc', expiresAt: now }), now), null);
  const rec = tokenRecord('session-token', now, TOKEN_TTL_S);
  assert.equal(readCachedToken(rec.json, now), 'session-token');
  assert.equal(rec.expirationTtl, TOKEN_TTL_S);

  const store = new Map<string, string>();
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => { store.set(key, value); },
    delete: async (key: string) => { store.delete(key); },
  };
  await saveToken(kv, 'session-token', now);
  assert.equal(await loadToken(kv, now), 'session-token');
  assert.equal(await loadToken(kv, now + TOKEN_TTL_S * 1000), null);
});

test('quick-stats only asks for a wider fetch when the counter is ahead', () => {
  assert.equal(needsWiderLookback(null, 0, 1), false);
  assert.equal(needsWiderLookback(10, 9, 1), false);
  assert.equal(needsWiderLookback(12, 9, 1), true);
});

test('poll uses the cached token and does not put the password in the error', async () => {
  const secret = 's3cret-password';
  const calls: string[] = [];
  const store = new Map<string, string>();
  store.set('sync:access-token', tokenRecord('cached-token', Date.parse(DEVICE)).json);
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => { store.set(key, value); },
    delete: async (key: string) => { store.delete(key); },
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    assert.equal(auth, 'Bearer cached-token');
    assert.equal(String(init?.body ?? '').includes(secret), false);
    if (url.includes('grind-event/query')) {
      return new Response(JSON.stringify({ items: [event(), event()] }), { status: 200 });
    }
    if (url.includes('quick-stats')) {
      return new Response(JSON.stringify({ items: [{ totalGrinds: 4, storeId: 1 }] }), { status: 200 });
    }
    return new Response('no', { status: 500 });
  };
  const sent: { id: string }[] = [];
  const result = await pollSync({
    CACHE: kv,
    DB: { prepare: () => ({ first: async () => ({ n: 3 }) }) } as unknown as D1Database,
    GRIND_QUEUE: { sendBatch: async (messages) => { for (const m of messages) sent.push({ id: m.body.grind.id }); } },
    SYNC_EMAIL: 'abe@example.com',
    SYNC_PASSWORD: secret,
    SYNC_DEVICE_ID: 'device-1',
  }, fetchImpl, Date.parse(DEVICE) + 60_000);
  assert.equal(result.queued, 1);
  assert.deepEqual(sent.map((s) => s.id), [event().eventUuid]);
  assert.equal(calls.some((url) => url.includes('/api/security-service/auth/token')), false);
  await assert.rejects(
    () => pollSync({
      CACHE: { get: async () => null, put: async () => {}, delete: async () => {} },
      DB: { prepare: () => ({ first: async () => ({ n: 0 }) }) } as unknown as D1Database,
      GRIND_QUEUE: { sendBatch: async () => {} },
      SYNC_EMAIL: 'abe@example.com',
      SYNC_PASSWORD: secret,
      SYNC_DEVICE_ID: 'device-1',
    }, async () => new Response('nope', { status: 500 }), Date.parse(DEVICE)),
    (err: unknown) => {
      assert.match(String(err), /sync http 500/);
      assert.equal(String(err).includes(secret), false);
      return true;
    },
  );
});
