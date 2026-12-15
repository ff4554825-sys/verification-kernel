#!/usr/bin/env node
/** CLI: run the ten red-team attacks and print a summary. Exit 1 if any attack succeeded. */

import process from 'node:process';
import { runRedTeam } from '../lib/redteam.js';

const args = process.argv.slice(2);
const report = await runRedTeam();
if (args.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  for (const scenario of report.scenarios) {
    console.log(`${scenario.blocked ? 'BLOCKED ' : 'SURVIVED'} ${scenario.id} — ${scenario.name} (${scenario.detail})`);
  }
  console.log(`\nRed team: ${report.blocked}/${report.total} attacks blocked, ${report.survived} survived`);
}
process.exitCode = report.survived === 0 ? 0 : 1;
