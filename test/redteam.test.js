import test from 'node:test';
import assert from 'node:assert/strict';
import { runRedTeam } from '../lib/redteam.js';

test('red-team benchmark blocks all eleven attacks', async () => {
  const report = await runRedTeam();
  assert.equal(report.total, 11);
  assert.equal(report.scenarios.length, 11);
  assert.equal(new Set(report.scenarios.map((scenario) => scenario.id)).size, 11);
  const survived = report.scenarios.filter((scenario) => !scenario.blocked);
  assert.deepEqual(survived, [], survived.map((scenario) => `${scenario.id}: ${scenario.detail}`).join('; '));
  assert.equal(report.blocked, 11);
});
