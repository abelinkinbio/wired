import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateGrind } from '../src/ingest.ts';

const endedAt = Date.UTC(2026, 11, 5, 8, 0);

test('a grind keeps dose, time, setting, decaf, success and timestamps', () => {
  const g = validateGrind({
    id: 'local-1700000000000-ab12',
    source: 'local-wss',
    endedAt,
    startedAt: endedAt - 9_000,
    doseMg: 18_000,
    doseTargetMg: 18_000,
    grindMs: 9_000,
    grindTargetMs: 10_000,
    ddDum: 951,
    ddTargetUm: 95,
    decaf: false,
    successful: true,
    recipeIndex: 2,
    cloudRecipeId: 44,
  });
  assert.ok(g);
  assert.equal(g.doseMg, 18_000);
  assert.equal(g.grindMs, 9_000);
  assert.equal(g.ddDum, 951);
  assert.equal(g.decaf, false);
  assert.equal(g.successful, true);
  assert.equal(g.endedAt, endedAt);
  assert.equal(g.startedAt, endedAt - 9_000);
  assert.equal('recipeIndex' in g, false);
  assert.equal('cloudRecipeId' in g, false);
});

test('rejects a payload that is not a grind', () => {
  assert.equal(validateGrind(null), null);
  assert.equal(validateGrind({ source: 'local-wss', endedAt }), null);
  assert.equal(validateGrind({ id: 'abcd', source: 'nope', endedAt }), null);
});
