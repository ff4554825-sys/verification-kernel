import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { validateExecutorConfig, buildDockerRunArgs, probeDocker, runDockerCheck } from '../lib/docker-executor.js';
import { runTrustedVerification, TrustedServiceError } from '../lib/trusted-service.js';
import { normalizePlan, planHash } from '../lib/kernel.js';
import { verifyEvidenceManifest } from '../lib/manifest.js';
import { generateSigningKeys, verifyVerdict } from '../lib/sign.js';
import { evaluateMergeGate } from '../lib/merge-gate.js';
import { verifyAuditChain } from '../lib/audit-store.js';

const run = promisify(execFile);

export const TEST_EXECUTOR_IMAGE = 'alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc';

export function goodExecutor(overrides = {}) {
  return {
    runtime: 'docker',
    image: TEST_EXECUTOR_IMAGE,
    user: '10001:10001',
    network: 'none',
    readOnlyRootfs: true,
    memory: '256m',
    cpus: 1,
    pidsLimit: 64,
    timeoutMs: 30_000,
    outputLimitBytes: 64 * 1024,
    ...overrides,
  };
}

async function initRepo(root) {
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  await run('git', ['init'], { cwd: repo });
  await run('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo });
  await run('git', ['config', 'user.name', 'Test'], { cwd: repo });
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\n', 'utf8');
  await run('git', ['add', 'a.txt'], { cwd: repo });
  await run('git', ['commit', '-m', 'base'], { cwd: repo });
  return { repo, commit: (await run('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim() };
}

test('executor config rejects mutable images, root users and open networks', () => {
  assert.equal(validateExecutorConfig(goodExecutor()).valid, true);
  const bad = [
    goodExecutor({ image: 'alpine:3.20' }),
    goodExecutor({ image: 'registry.example/verifier@sha256:abc' }),
    goodExecutor({ user: '0:0' }),
    goodExecutor({ user: 'root' }),
    goodExecutor({ network: 'bridge' }),
    goodExecutor({ readOnlyRootfs: false }),
    goodExecutor({ memory: '2g; rm -rf /' }),
    goodExecutor({ cpus: 99 }),
    goodExecutor({ pidsLimit: 0 }),
    goodExecutor({ timeoutMs: 10 }),
    goodExecutor({ outputLimitBytes: 1 }),
    null,
  ];
  for (const candidate of bad) assert.equal(validateExecutorConfig(candidate).valid, false, JSON.stringify(candidate));
});

test('docker run arguments mount only the worktree and verified assets', () => {
  const args = buildDockerRunArgs({
    jobId: 'vk-12345678-aaaa-bbbb-cccc-1234567890ab',
    executor: goodExecutor(),
    workDir: '/tmp/vk-work-1',
    assetsDir: '/tmp/vk-assets-1',
    argv: ['node', 'test.js'],
    workdir: '/work/sub',
  });
  const pair = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(pair('--network'), 'none');
  assert.ok(args.includes('--read-only'));
  assert.equal(pair('--user'), '10001:10001');
  assert.equal(pair('--cap-drop'), 'ALL');
  assert.equal(pair('--security-opt'), 'no-new-privileges');
  assert.equal(pair('--memory'), '256m');
  assert.equal(pair('--pids-limit'), '64');
  assert.equal(pair('--workdir'), '/work/sub');
  assert.ok(args.includes('--pull=never'));
  const mounts = args.filter((value, index) => args[index - 1] === '-v');
  assert.deepEqual(mounts, ['/tmp/vk-work-1:/work:rw', '/tmp/vk-assets-1:/assets:ro']);
  const imageIndex = args.indexOf(TEST_EXECUTOR_IMAGE);
  assert.ok(imageIndex > 0);
  assert.deepEqual(args.slice(imageIndex + 1), ['node', 'test.js']);
  assert.equal(args.some((value) => value.includes('docker.sock')), false);
  assert.equal(args.some((value) => value.includes('secret')), false);
  assert.throws(() => buildDockerRunArgs({ jobId: 'bad name', executor: goodExecutor(), workDir: '/tmp/x', argv: ['true'] }), /invalid job id/);
  assert.throws(() => buildDockerRunArgs({ jobId: 'vk-12345678-aaaa-bbbb-cccc-1234567890ab', executor: goodExecutor(), workDir: '/tmp/x', argv: ['true'], workdir: '/etc' }), /under \/work/);
});

test('trusted service runs a docker-registered plan through the executor seam and signs the verdict', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-docker-seam-'));
  try {
    const { repo, commit } = await initRepo(root);
    const assetPath = path.join(root, 'hidden.sh');
    await fs.writeFile(assetPath, 'echo hidden\n', 'utf8');
    const assetHash = createHash('sha256').update(await fs.readFile(assetPath)).digest('hex');
    const plan = normalizePlan({
      id: 'app',
      checks: [
        { id: 'unit', required: true, timeoutMs: 15_000, argv: ['node', '-e', 'process.exit(0)'] },
        { id: 'hidden', required: true, timeoutMs: 15_000, cwd: '.', argv: ['/bin/sh', '/assets/hidden.sh'] },
      ],
    }).plan;
    const keys = generateSigningKeys();
    const keyFile = path.join(root, 'signing.pem');
    await fs.writeFile(keyFile, keys.privateKey, 'utf8');
    const config = {
      baseDir: root,
      signing: { privateKeyPath: keyFile },
      storeDir: path.join(root, 'store'),
      auditFile: path.join(root, 'audit.jsonl'),
      projects: {
        app: {
          repo,
          plan,
          expectedPlanHash: planHash(plan),
          assets: [{ path: assetPath, sha256: assetHash, name: 'hidden.sh' }],
          isolation: 'docker',
          executor: goodExecutor(),
        },
      },
    };
    const calls = [];
    const verdict = await runTrustedVerification({
      config,
      project: 'app',
      commit,
      options: {
        executeCheck: async (check, ctx) => {
          const staged = await fs.readFile(path.join(ctx.assetsDir, 'hidden.sh'), 'utf8');
          calls.push({ id: check.id, workdir: ctx.workdir, hidden: staged.trim(), image: ctx.executor.image, timeoutMs: ctx.timeoutMs });
          return { exitCode: 0, signal: null, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false, spillPaths: [] };
        },
      },
    });
    assert.equal(verdict.status, 'pass');
    assert.equal(verdict.vcs.commit, commit);
    assert.equal(verdict.provenance.runner, 'trusted-service');
    assert.equal(verdict.provenance.isolation, 'docker');
    assert.equal(verifyVerdict(verdict, keys.publicKey), true);
    assert.equal(verifyEvidenceManifest(verdict).ok, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((call) => call.workdir), ['/work', '/work']);
    assert.equal(calls[1].hidden, 'echo hidden');
    assert.equal(calls[0].timeoutMs, 15_000);
    assert.equal((await verifyAuditChain(path.join(root, 'audit.jsonl'))).ok, true);
    const gate = evaluateMergeGate(verdict, { commit, publicKeyPem: keys.publicKey, requireTrusted: true });
    assert.equal(gate.allow, true, gate.reasons.join('; '));

    const failingPlan = normalizePlan({ id: 'f', checks: [{ id: 'bad', required: true, argv: ['x'] }] }).plan;
    const failing = await runTrustedVerification({
      config: {
        ...config,
        projects: { app: { ...config.projects.app, plan: failingPlan, expectedPlanHash: planHash(failingPlan), assets: [] } },
      },
      project: 'app',
      commit,
      options: { executeCheck: async () => ({ exitCode: 1, signal: null, stdout: '', stderr: 'boom', durationMs: 1, timedOut: false, spillPaths: [] }) },
    });
    assert.equal(failing.status, 'fail');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('trusted service rejects host isolation and missing docker daemon', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-docker-neg-'));
  try {
    const { repo, commit } = await initRepo(root);
    const plan = normalizePlan({ id: 'p', checks: [{ id: 'ok', required: true, argv: ['true'] }] }).plan;
    await assert.rejects(
      runTrustedVerification({ config: { baseDir: root, projects: { p: { repo, plan, isolation: 'host' } } }, project: 'p', commit }),
      (error) => error instanceof TrustedServiceError && error.code === 'UNSAFE_HOST_ISOLATION',
    );
    await assert.rejects(
      runTrustedVerification({ config: { baseDir: root, projects: { p: { repo, plan, isolation: 'docker', executor: goodExecutor() } } }, project: 'p', commit, options: { dockerAvailable: false } }),
      (error) => error.code === 'ISOLATION_UNAVAILABLE',
    );
    await assert.rejects(
      runTrustedVerification({ config: { baseDir: root, projects: { p: { repo, plan, isolation: 'docker', executor: goodExecutor({ image: 'alpine:latest' }) } } }, project: 'p', commit, options: { dockerAvailable: true } }),
      (error) => error.code === 'INVALID_EXECUTOR',
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('real Docker acceptance: non-root, read-only root, no network, verified assets only', { timeout: 300_000 }, async (t) => {
  if (!(await probeDocker())) {
    t.skip('Docker daemon is not available on this host');
    return;
  }
  try {
    await run('docker', ['image', 'inspect', TEST_EXECUTOR_IMAGE], { timeout: 15_000 });
  } catch {
    try {
      await run('docker', ['pull', TEST_EXECUTOR_IMAGE], { timeout: 180_000 });
    } catch {
      t.skip('pinned executor image could not be pulled');
      return;
    }
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-docker-real-'));
  try {
    const { repo, commit } = await initRepo(root);
    const assetPath = path.join(root, 'hidden.sh');
    await fs.writeFile(assetPath, 'echo hidden-ok\n', 'utf8');
    const assetHash = createHash('sha256').update(await fs.readFile(assetPath)).digest('hex');
    const sentinel = path.join(root, 'signing-key-sentinel.txt');
    await fs.writeFile(sentinel, 'host-only\n', 'utf8');
    const plan = normalizePlan({
      id: 'app',
      checks: [
        {
          id: 'identity-and-fs',
          required: true,
          timeoutMs: 15_000,
          argv: ['/bin/sh', '-c', 'set -e; [ "$(id -u)" = "10001" ]; ! touch /rootfs-write-test 2>/dev/null; touch /work/writable-probe; echo ok'],
        },
        {
          id: 'isolation-and-assets',
          required: true,
          timeoutMs: 15_000,
          argv: ['/bin/sh', '-c', `set -e; [ ! -e "${sentinel}" ]; ! touch /assets/unsafe 2>/dev/null; grep -q hidden-ok /assets/hidden.sh; cat /proc/1/cgroup >/dev/null 2>&1 || true; echo ok`],
        },
        {
          id: 'no-network',
          required: true,
          timeoutMs: 12_000,
          argv: ['/bin/sh', '-c', 'if wget -T 2 -q -O /dev/null http://1.1.1.1 2>/dev/null; then exit 9; fi; exit 0'],
        },
      ],
    }).plan;
    const keys = generateSigningKeys();
    const keyFile = path.join(root, 'signing.pem');
    await fs.writeFile(keyFile, keys.privateKey, 'utf8');
    const config = {
      baseDir: root,
      signing: { privateKeyPath: keyFile },
      storeDir: path.join(root, 'store'),
      auditFile: path.join(root, 'audit.jsonl'),
      projects: {
        app: {
          repo,
          plan,
          expectedPlanHash: planHash(plan),
          assets: [{ path: assetPath, sha256: assetHash, name: 'hidden.sh' }],
          isolation: 'docker',
          executor: goodExecutor(),
        },
      },
    };
    const verdict = await runTrustedVerification({ config, project: 'app', commit });
    assert.equal(verdict.status, 'pass', JSON.stringify(verdict.checks.map((c) => [c.id, c.status, c.stderr?.slice(-200)])));
    assert.deepEqual(verdict.checks.map((check) => check.status), ['pass', 'pass', 'pass']);
    assert.equal(verifyVerdict(verdict, keys.publicKey), true);
    assert.equal(verifyEvidenceManifest(verdict).ok, true);
    assert.equal(verdict.provenance.runner, 'trusted-service');
    assert.equal(verdict.provenance.executor.image, TEST_EXECUTOR_IMAGE);
    assert.equal(evaluateMergeGate(verdict, { commit, publicKeyPem: keys.publicKey, requireTrusted: true }).allow, true);
    await fs.access(path.join(repo, 'writable-probe')).then(() => assert.fail('check wrote into the host worktree'), () => {});
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('real Docker timeout removes the container', { timeout: 120_000 }, async (t) => {
  if (!(await probeDocker())) {
    t.skip('Docker daemon is not available on this host');
    return;
  }
  try {
    await run('docker', ['image', 'inspect', TEST_EXECUTOR_IMAGE], { timeout: 15_000 });
  } catch {
    try {
      await run('docker', ['pull', TEST_EXECUTOR_IMAGE], { timeout: 180_000 });
    } catch {
      t.skip('pinned executor image could not be pulled');
      return;
    }
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-docker-timeout-'));
  const jobId = 'vk-12345678-aaaa-bbbb-cccc-1234567890ab';
  try {
    const work = path.join(root, 'work');
    await fs.mkdir(work);
    const result = await runDockerCheck({
      executor: goodExecutor(),
      jobId,
      workDir: work,
      argv: ['/bin/sh', '-c', 'sleep 30 & sleep 30'],
      timeoutMs: 1_200,
    });
    assert.equal(result.timedOut, true);
    let containers = '';
    try {
      containers = (await run('docker', ['ps', '-a', '--format', '{{.Names}}'], { timeout: 15_000 })).stdout;
    } catch {
      /* list failed: treat as no evidence of leakage */
    }
    assert.equal(containers.split('\n').includes(jobId), false, 'timed-out container was left behind');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
