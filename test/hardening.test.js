import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runCommand, buildChildEnv } from '../lib/exec.js';
import { buildDockerArgs } from '../lib/test-patch-docker.js';
import { readGitState } from '../lib/git-head.js';
import { runPlan, resummarize } from '../lib/kernel.js';

const run = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findGit() {
  for (const candidate of [process.env.GIT_EXECUTABLE, 'git'].filter(Boolean)) {
    try {
      await run(candidate, ['--version'], { timeout: 5_000 });
      return candidate;
    } catch {
      /* next */
    }
  }
  return null;
}

test('checks do not inherit host credentials', async () => {
  process.env.VK_TEST_SECRET_TOKEN = 'do-not-leak';
  try {
    const result = await runCommand({
      id: 'env',
      argv: [process.execPath, '-e', 'console.log(JSON.stringify({ secret: process.env.VK_TEST_SECRET_TOKEN ?? null, path: typeof process.env.PATH, check: process.env.VERIFICATION_CHECK_ID }))'],
    }, { cwd: process.cwd(), timeoutMs: 10_000, planId: 'p1' });
    assert.equal(result.exitCode, 0, result.stderr);
    const seen = JSON.parse(result.stdout.trim());
    assert.equal(seen.secret, null);
    assert.equal(seen.path, 'string');
    assert.equal(seen.check, 'env');

    const withExtra = buildChildEnv({ source: { PATH: '/bin', VK_OTHER: 'x' }, check: { id: 'c' }, extra: { VK_ALLOWED: 'yes', 'bad name': 'no' } });
    assert.deepEqual(withExtra, {
      PATH: '/bin',
      VK_ALLOWED: 'yes',
      VERIFICATION_CHECK_ID: 'c',
      VERIFICATION_ATTEMPT: '0',
    });
  } finally {
    delete process.env.VK_TEST_SECRET_TOKEN;
  }
});

test('a timed-out check kills SIGTERM-resistant descendants', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-process-tree-'));
  const marker = path.join(dir, 'heartbeat.log');
  const grandchildScript = [
    'process.on("SIGTERM", () => {});',
    'const fs = require("node:fs");',
    `setInterval(() => fs.appendFileSync(${JSON.stringify(marker)}, "."), 20);`,
  ].join(' ');
  const script = [
    'const { spawn } = require("node:child_process");',
    `const child = spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { stdio: "ignore" });`,
    'console.log(child.pid);',
    'setInterval(() => {}, 1000);',
  ].join(' ');
  let grandchild = null;
  try {
    const result = await runCommand({ id: 'tree', argv: [process.execPath, '-e', script] }, { cwd: process.cwd(), timeoutMs: 700 });
    assert.equal(result.timedOut, true);
    grandchild = Number.parseInt(result.stdout.trim().split(/\s+/u)[0], 10);
    assert.ok(Number.isInteger(grandchild) && grandchild > 0, `no pid in ${JSON.stringify(result.stdout)}`);

    // A zombie may still answer kill(pid, 0), but it cannot execute. A
    // heartbeat is a portable behavioral check that the descendant stopped.
    await sleep(150);
    const size = async () => {
      try { return (await fs.stat(marker)).size; } catch { return 0; }
    };
    const first = await size();
    await sleep(200);
    const second = await size();
    assert.equal(second, first, 'SIGTERM-resistant grandchild kept executing after timeout');
  } finally {
    if (grandchild !== null) {
      try { process.kill(grandchild, 'SIGKILL'); } catch { /* already gone */ }
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('docker isolation arguments are hardened', () => {
  const args = buildDockerArgs({ temp: '/tmp/work', image: 'img:local', command: ['/opt/node/bin/node', 'test.js'], env: {} });
  const pair = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(pair('--network'), 'none');
  assert.equal(pair('--security-opt'), 'no-new-privileges');
  assert.equal(pair('--cap-drop'), 'ALL');
  assert.ok(args.includes('--read-only'));
  assert.equal(pair('--user'), '10001:10001');
  assert.equal(pair('--memory'), '2g');
  assert.equal(pair('--cpus'), '2');
  assert.equal(pair('--pids-limit'), '128');
  assert.match(pair('--tmpfs'), /^\/tmp:.*noexec/u);
  const tail = args.slice(-3);
  assert.deepEqual(tail, ['img:local', '/opt/node/bin/node', 'test.js']);
});

test('verdict records git state and CLI can require a commit', async (t) => {
  const gitPath = await findGit();
  if (gitPath === null) {
    t.skip('git is not available');
    return;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-commit-'));
  try {
    const git = (args) => run(gitPath, args, { cwd: dir, timeout: 10_000 });
    await git(['init']);
    await git(['config', 'user.email', 'test@example.invalid']);
    await git(['config', 'user.name', 'Test']);
    await fs.writeFile(path.join(dir, 'a.js'), 'module.exports = 1;\n', 'utf8');
    await fs.writeFile(path.join(dir, 'plan.json'), JSON.stringify({
      id: 'bound',
      checks: [{ id: 'ok', argv: [process.execPath, '-e', 'process.exit(0)'] }],
    }), 'utf8');
    await git(['add', 'a.js', 'plan.json']);
    await git(['commit', '-m', 'base']);
    const { stdout: headOut } = await git(['rev-parse', 'HEAD']);
    const head = headOut.trim();
    const state = await readGitState(dir);
    assert.deepEqual(state, { commit: head, dirty: false });

    const ok = await run(process.execPath, [path.resolve('bin/verify.js'), '--plan', 'plan.json', '--cwd', dir, '--expect-commit', head, '--json']);
    const payload = JSON.parse(ok.stdout);
    assert.equal(payload.verdict.status, 'pass');
    assert.equal(payload.verdict.vcs.commit, head);
    assert.equal(payload.verdict.vcs.dirty, false);

    await fs.writeFile(path.join(dir, 'a.js'), 'module.exports = 2;\n', 'utf8');
    assert.deepEqual(await readGitState(dir), { commit: head, dirty: true });

    await assert.rejects(
      run(process.execPath, [path.resolve('bin/verify.js'), '--plan', 'plan.json', '--cwd', dir, '--expect-commit', '0'.repeat(40), '--json']),
      (error) => error.code === 2 && /Commit mismatch/u.test(String(error.stderr)),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('vcs binding survives runPlan and resummarize', async () => {
  const vcs = { commit: 'a'.repeat(40), dirty: false };
  const plan = { id: 'p', planHash: 'h', checks: [{ id: 'ok', required: true, argv: ['true'] }] };
  const verdict = await runPlan(plan, {
    cwd: process.cwd(),
    vcs,
    runCommand: async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '', durationMs: 1, timedOut: false }),
  });
  assert.deepEqual(verdict.vcs, vcs);
  assert.deepEqual(resummarize(verdict).vcs, vcs);
});

test('runPlan forwards only explicitly allowed extra env', async () => {
  process.env.VK_TEST_SECRET_TOKEN = 'still-not-leaked';
  try {
    const script = 'console.log(JSON.stringify({ flag: process.env.VK_PLAN_FLAG ?? null, secret: process.env.VK_TEST_SECRET_TOKEN ?? null }))';
    const verdict = await runPlan({ id: 'env', checks: [{ id: 'e', required: true, argv: [process.execPath, '-e', script], timeoutMs: 5_000 }] }, {
      cwd: process.cwd(),
      env: { VK_PLAN_FLAG: 'on' },
      runCommand: (check, options) => runCommand(check, options),
    });
    assert.equal(verdict.status, 'pass', verdict.checks[0].stderr);
    assert.deepEqual(JSON.parse(verdict.checks[0].stdout.trim()), { flag: 'on', secret: null });
  } finally {
    delete process.env.VK_TEST_SECRET_TOKEN;
  }
});
