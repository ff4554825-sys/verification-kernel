#!/usr/bin/env node
/** CLI: gate a merge on a verdict file. Exit 0 allow, 1 deny, 2 usage/input error. */

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { evaluateMergeGate } from '../lib/merge-gate.js';

const args = process.argv.slice(2);
const options = {
  verdictPath: null,
  commit: process.env.GITHUB_SHA ?? null,
  publicKeyPath: null,
  requireSigned: false,
  requireTrusted: false,
  expectedPlanHash: null,
  allowDirty: false,
  json: false,
};
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--verdict') options.verdictPath = args[++index] ?? null;
  else if (arg === '--commit') options.commit = args[++index] ?? null;
  else if (arg === '--public-key') options.publicKeyPath = args[++index] ?? null;
  else if (arg === '--require-signed') options.requireSigned = true;
  else if (arg === '--require-trusted') options.requireTrusted = true;
  else if (arg === '--expect-plan-hash') options.expectedPlanHash = args[++index] ?? null;
  else if (arg === '--allow-dirty') options.allowDirty = true;
  else if (arg === '--json') options.json = true;
  else if (arg === '--help' || arg === '-h') {
    console.log('Usage: node bin/merge-gate.js --verdict <file> [--commit <sha>] [--public-key <pem>] [--require-signed] [--require-trusted] [--expect-plan-hash <sha>] [--allow-dirty] [--json]');
    process.exit(0);
  } else {
    console.error(`unknown argument: ${arg}`);
    process.exit(2);
  }
}
if (options.verdictPath === null) {
  console.error('--verdict is required');
  process.exit(2);
}
let verdict;
try {
  verdict = JSON.parse(await fs.readFile(path.resolve(options.verdictPath), 'utf8'));
} catch (error) {
  console.error(`cannot read verdict: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}
let publicKeyPem = null;
if (options.publicKeyPath !== null) {
  try {
    publicKeyPem = await fs.readFile(path.resolve(options.publicKeyPath), 'utf8');
  } catch (error) {
    console.error(`cannot read public key: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}
const result = evaluateMergeGate(verdict, {
  commit: options.commit,
  requireClean: !options.allowDirty,
  publicKeyPem,
  requireSigned: options.requireSigned,
  requireTrusted: options.requireTrusted,
  expectedPlanHash: options.expectedPlanHash,
});
if (options.json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(result.allow ? 'MERGE: ALLOW' : `MERGE: DENY (${result.reasons.join('; ')})`);
}
process.exitCode = result.allow ? 0 : 1;
