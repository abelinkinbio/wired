import { test } from 'node:test';
import assert from 'node:assert/strict';
import { longestStreak } from '../src/logic.ts';

test('longest streak of consecutive days', () => {
  assert.equal(longestStreak(['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-05']), 3);
  assert.equal(longestStreak(['2026-01-01', '2026-01-03']), 1);
  assert.equal(longestStreak([]), 0);
});
