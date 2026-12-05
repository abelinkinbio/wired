import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATE_FRESH_MS, cachedStatus, computeStatus, localParts, quarterOf, remoteStartRefusal, toRow } from '../src/logic.ts';

const opts = { tz: 'Europe/Lisbon', caffeineMgPerG: 4 };

test('Lisbon local date handles the winter/summer offset', () => {
  assert.deepEqual(localParts(Date.UTC(2026, 6, 1, 23, 30), 'Europe/Lisbon'), { date: '2026-07-02', hour: 0 });
  assert.deepEqual(localParts(Date.UTC(2026, 11, 5, 8, 15), 'Europe/Lisbon'), { date: '2026-12-05', hour: 8 });
});

test('quarters', () => {
  assert.equal(quarterOf('2026-01-01'), '2026-Q1');
  assert.equal(quarterOf('2026-12-31'), '2026-Q4');
  assert.equal(quarterOf('2026-06-30'), '2026-Q2');
});

test('status: yes inside 2h, no after', () => {
  const last = Date.UTC(2026, 11, 5, 8, 0);
  const base = { windowMinutes: 120, lastCoffeeAt: last, grindsToday: 1, grinderState: 'idle' as const, bridgeOnline: true };
  assert.equal(computeStatus({ ...base, now: last + 119 * 60_000 }).caffeinated, true);
  assert.equal(computeStatus({ ...base, now: last + 120 * 60_000 }).caffeinated, false);
  assert.equal(computeStatus({ ...base, lastCoffeeAt: null, now: last }).caffeinated, false);
});

test('decaf never counts as caffeinated fuel; purges do not count', () => {
  const t = Date.UTC(2026, 11, 5, 8, 0);
  const reg = toRow({ id: 'a1b2', source: 'local-wss', endedAt: t, doseMg: 18_000 }, opts);
  assert.equal(reg.isDecaf, false); assert.equal(reg.caffeineMgEst, 72); assert.equal(reg.countsAsCoffee, true);
  const decaf = toRow({ id: 'a1b3', source: 'local-wss', endedAt: t, doseMg: 18_000, decaf: true }, opts);
  assert.equal(decaf.isDecaf, true); assert.equal(decaf.caffeineMgEst, 0);
  const purge = toRow({ id: 'a1b4', source: 'local-wss', endedAt: t, doseMg: 2_000 }, opts);
  assert.equal(purge.countsAsCoffee, false);
  const failed = toRow({ id: 'a1b5', source: 'sync-cloud', endedAt: t, doseMg: 18_000, successful: false }, opts);
  assert.equal(failed.countsAsCoffee, false);
});

const ok = {
  mode: 'live' as const, bridgeOnline: true, grinderState: 'idle' as const, stateAgeMs: 800,
  loadCellG: 420, requirePortafilterWeight: true, minPortafilterG: 250, nowHour: 7,
};

test('cached status clears a stale yes and expires at the Lisbon day boundary', () => {
  const last = Date.UTC(2026, 11, 5, 8, 0);
  const status = computeStatus({
    now: last, windowMinutes: 120, lastCoffeeAt: last, grindsToday: 1, grinderState: 'idle', bridgeOnline: true,
  });
  const later = cachedStatus(status, last + 121 * 60_000, 'Europe/Lisbon');
  assert.ok(later);
  assert.equal(later!.caffeinated, false);
  const nextDay = Date.UTC(2026, 11, 6, 8, 0);
  assert.equal(cachedStatus({ ...status, updatedAt: last }, nextDay, 'Europe/Lisbon'), null);
});

test('grinder sample stays fresh across one 15-minute poll', () => {
  assert.ok(STATE_FRESH_MS > 900_000);
  assert.ok(STATE_FRESH_MS < 30 * 60_000);
});

test('remote start gate: happy path', () => assert.equal(remoteStartRefusal(ok), null));
test('remote start gate: fails closed on every unsafe variation', () => {
  assert.match(remoteStartRefusal({ ...ok, mode: 'off' })!, /switched off/);
  assert.match(remoteStartRefusal({ ...ok, bridgeOnline: false })!, /offline/);
  assert.match(remoteStartRefusal({ ...ok, stateAgeMs: 9_000 })!, /stale/);
  assert.match(remoteStartRefusal({ ...ok, loadCellG: 3 })!, /no portafilter/);
  assert.match(remoteStartRefusal({ ...ok, nowHour: 3 })!, /morning window/);
});
