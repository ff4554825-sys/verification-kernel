#!/usr/bin/env node
/** CLI for agents/hooks: submit <project, commit> to the trusted runner and exit by verdict. */

import process from 'node:process';
import { readGitState } from '../lib/git-head.js';
import { renderVerdict } from '../lib/kernel.js';

const args = process.argv.slice(2);
const options = { url: process.env.VK_RUNNER_URL ?? null, token: process.env.VK_RUNNER_TOKEN ?? null, project: null, repo: process.cwd(), commit: null, json: false };
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--url') options.url = args[++index] ?? null;
  else if (arg === '--token') options.token = args[++index] ?? null;
  else if (arg === '--project') options.project = args[++index] ?? null;
  else if (arg === '--repo') options.repo = args[++index] ?? options.repo;
  else if (arg === '--commit') options.commit = args[++index] ?? null;
  else if (arg === '--json') options.json = true;
  else if (arg === '--help' || arg === '-h') {
    console.log('Usage: node bin/agent-verify.js --url <runner> --project <id> [--repo <dir>] [--token <token>] [--commit <sha>] [--json]');
    process.exit(0);
  } else {
    console.error(`unknown argument: ${arg}`);
    process.exit(2);
  }
}
if (options.url === null || options.project === null) {
  console.error('--url and --project are required');
  process.exit(2);
}
let commit = options.commit;
if (commit === null) {
  const state = await readGitState(options.repo);
  if (state === null) {
    console.error('cannot determine git HEAD; pass --commit');
    process.exit(2);
  }
  commit = state.commit;
  if (state.dirty === true) console.error('warning: work tree has uncommitted changes; the runner verifies the committed HEAD only');
}
let response;
try {
  response = await fetch(new URL('/verify', options.url), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.token === null ? {} : { authorization: `Bearer ${options.token}` }),
    },
    body: JSON.stringify({ project: options.project, commit }),
  });
} catch (error) {
  console.error(`runner unreachable: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}
let payload;
try {
  payload = await response.json();
} catch {
  payload = null;
}
if (!response.ok || payload?.verdict === undefined) {
  console.error(JSON.stringify(payload ?? { error: `HTTP ${response.status}` }));
  process.exit(2);
}
const verdict = payload.verdict;
if (options.json) console.log(JSON.stringify(verdict, null, 2));
else console.log(renderVerdict(verdict));
process.exitCode = verdict.status === 'pass' ? 0 : 1;
