#!/usr/bin/env node
/** Concurrency soak for the trusted runner: N requests, C in flight, then audit/signature checks. */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startTrustedService } from '../lib/trusted-service.js';
import { normalizePlan, planHash } from '../lib/kernel.js';
import { generateSigningKeys, verifyVerdict } from '../lib/sign.js';
import { verifyAuditChain } from '../lib/audit-store.js';
import { verifyEvidenceManifest } from '../lib/manifest.js';

const execFileAsync = promisify(execFile);
const total = Number.parseInt(process.env.VK_SOAK_REQUESTS ?? '24', 10);
const concurrency = Number.parseInt(process.env.VK_SOAK_CONCURRENCY ?? '4', 10);

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-soak-'));
let service = null;
try {
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  await execFileAsync('git', ['init'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.email', 'soak@example.invalid'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.name', 'Soak'], { cwd: repo });
  await fs.writeFile(path.join(repo, 'a.txt'), 'soak\n');
  await execFileAsync('git', ['add', 'a.txt'], { cwd: repo });
  await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo });
  const commit = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();

  const keys = generateSigningKeys();
  const keyFile = path.join(root, 'signing.pem');
  await fs.writeFile(keyFile, keys.privateKey);
  const plan = normalizePlan({
    id: 'soak',
    checks: [{ id: 'unit', required: true, timeoutMs: 15_000, argv: [process.execPath, '-e', 'process.exit(0)'] }],
  }).plan;
  const token = 'soak-token';
  service = await startTrustedService({
    port: 0,
    token,
    config: {
      baseDir: root,
      token,
      signing: { privateKeyPath: keyFile },
      storeDir: path.join(root, 'verdicts'),
      auditFile: path.join(root, 'audit.jsonl'),
      projects: { soak: { repo, plan, expectedPlanHash: planHash(plan) } },
    },
  });

  const latencies = [];
  let failed = 0;
  let signedOk = 0;
  async function one() {
    const started = Date.now();
    const response = await fetch(new URL('/verify', service.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ project: 'soak', commit }),
    });
    const payload = await response.json();
    latencies.push(Date.now() - started);
    if (!response.ok || payload?.verdict?.status !== 'pass') {
      failed += 1;
      return;
    }
    if (verifyVerdict(payload.verdict, keys.publicKey) && verifyEvidenceManifest(payload.verdict).ok) signedOk += 1;
  }
  let next = 0;
  async function worker() {
    while (next < total) {
      next += 1;
      await one();
    }
  }
  const startedAll = Date.now();
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedMs = Date.now() - startedAll;
  latencies.sort((a, b) => a - b);
  const percentile = (p) => latencies[Math.min(latencies.length - 1, Math.ceil((latencies.length) * p) - 1)] ?? null;
  const audit = await verifyAuditChain(path.join(root, 'audit.jsonl'));
  const result = {
    requests: total,
    concurrency,
    passed: total - failed,
    failed,
    signedAndSealed: signedOk,
    elapsedMs,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    auditChain: { ok: audit.ok, entries: audit.entries },
  };
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = failed === 0 && signedOk === total && audit.ok ? 0 : 1;
} finally {
  if (service !== null) await service.close();
  await fs.rm(root, { recursive: true, force: true });
}
