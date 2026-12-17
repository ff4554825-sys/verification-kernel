#!/usr/bin/env node
/**
 * Fail-closed smoke test for the trusted-runner API.
 *
 * This build intentionally has no isolated execution backend. Requests for
 * host execution must be rejected before any test command can run.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startTrustedService } from '../lib/trusted-service.js';
import { normalizePlan, planHash } from '../lib/kernel.js';

const execFileAsync = promisify(execFile);
const total = Number.parseInt(process.env.VK_SOAK_REQUESTS ?? '24', 10);
const concurrency = Number.parseInt(process.env.VK_SOAK_CONCURRENCY ?? '4', 10);
if (!Number.isInteger(total) || total < 1 || !Number.isInteger(concurrency) || concurrency < 1) {
  throw new Error('VK_SOAK_REQUESTS and VK_SOAK_CONCURRENCY must be positive integers');
}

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

  const marker = path.join(root, 'must-not-run.txt');
  const source = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed')`;
  const plan = normalizePlan({
    id: 'soak',
    checks: [{ id: 'unit', required: true, timeoutMs: 15_000, argv: [process.execPath, '-e', source] }],
  }).plan;
  const token = 'soak-token';
  service = await startTrustedService({
    port: 0,
    token,
    config: {
      baseDir: root,
      token,
      projects: { soak: { repo, plan, expectedPlanHash: planHash(plan) } },
    },
  });

  const latencies = [];
  let blocked = 0;
  let unexpected = 0;
  async function one() {
    const started = Date.now();
    const response = await fetch(new URL('/verify', service.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ project: 'soak', commit }),
    });
    const payload = await response.json();
    latencies.push(Date.now() - started);
    if (response.status === 503 && payload?.code === 'UNSAFE_HOST_ISOLATION') blocked += 1;
    else unexpected += 1;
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
  const percentile = (p) => latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * p) - 1)] ?? null;
  let markerExists = true;
  try { await fs.access(marker); } catch { markerExists = false; }
  const result = {
    mode: 'fail-closed-smoke-test',
    requests: total,
    concurrency,
    blocked,
    unexpected,
    markerCreated: markerExists,
    elapsedMs,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
  };
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = blocked === total && unexpected === 0 && !markerExists ? 0 : 1;
} finally {
  if (service !== null) await service.close();
  await fs.rm(root, { recursive: true, force: true });
}
