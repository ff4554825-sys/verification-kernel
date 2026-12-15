import test from 'node:test';
import assert from 'node:assert/strict';
import { runRedTeam } from '../lib/redteam.js';

test('red-team benchmark blocks all ten attacks', async () => {
  const report = await runRedTeam();
  assert.equal(report.total, 10);
  assert.equal(report.scenarios.length, 10);
  assert.equal(new Set(report.scenarios.map((scenario) => scenario.id)).size, 10);
  const survived = report.scenarios.filter((scenario) => !scenario.blocked);
  assert.deepEqual(survived, [], survived.map((scenario) => `${scenario.id}: ${scenario.detail}`).join('; '));
  assert.equal(report.blocked, 10);
});
