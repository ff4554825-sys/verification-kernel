import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildEvidenceManifest, withEvidenceManifestHash, verifyEvidenceManifest, manifestHash } from '../lib/manifest.js';
import { validateVerdict } from '../lib/verdict-schema.js';
import { appendAuditRecord, verifyAuditChain } from '../lib/audit-store.js';
import { startTrustedService, runTrustedVerification } from '../lib/trusted-service.js';
import { evaluateMergeGate } from '../lib/merge-gate.js';
import { normalizePlan, planHash } from '../lib/kernel.js';
import { generateSigningKeys, verifyVerdict } from '../lib/sign.js';
import { collectProvenance } from '../lib/provenance.js';

const run = promisify(execFile);

function unsignedVerdict(extra = {}) {
  return withEvidenceManifestHash({
    version: 1,
    schema: 2,
    id: 't',
    planHash: 'a'.repeat(64),
    status: 'pass',
    reason: 'all required checks passed',
    summary: 'unit:pass',
    checks: [{ id: 'unit', required: true, status: 'pass', exitCode: 0, signal: null, timedOut: false, attempts: 1, durationMs: 1, stdout: '', stderr: '', cwd: '' }],
    vcs: { commit: 'a'.repeat(40), dirty: false },
    provenance: collectProvenance({ runner: 'trusted-service' }),
    ...extra,
  });
}

test('evidence manifest seals checks and detects tampering', () => {
  const verdict = unsignedVerdict();
  assert.equal(manifestHash(buildEvidenceManifest(verdict)), verdict.evidenceManifestHash);
  assert.equal(verifyEvidenceManifest(verdict).ok, true);
  const edited = { ...verdict, checks: [{ ...verdict.checks[0], stdout: 'forged' }] };
  assert.equal(verifyEvidenceManifest(edited).ok, false);
  assert.equal(verifyEvidenceManifest({ ...verdict, evidenceManifestHash: undefined }).ok, false);
});

test('verdict schema validator accepts a verdict and rejects bad shapes', () => {
  assert.equal(validateVerdict(unsignedVerdict()).valid, true);
  assert.equal(validateVerdict({ ...unsignedVerdict(), status: 'done' }).valid, false);
  assert.equal(validateVerdict({ ...unsignedVerdict(), checks: [{ id: '', status: 'pass' }] }).valid, false);
  assert.equal(validateVerdict({ ...unsignedVerdict(), vcs: { commit: 'nope', dirty: false } }).valid, false);
  assert.equal(validateVerdict(null).valid, false);
});

test('audit store is append-only and hash-chained', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-audit-'));
  try {
    const file = path.join(dir, 'audit.jsonl');
    for (let index = 0; index < 3; index += 1) await appendAuditRecord(file, { n: index });
    let check = await verifyAuditChain(file);
    assert.equal(check.ok, true);
    assert.equal(check.entries, 3);
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    const edited = JSON.parse(lines[1]);
    edited.record.n = 99;
    lines[1] = JSON.stringify(edited);
    await fs.writeFile(file, `${lines.join('\n')}\n`, 'utf8');
    check = await verifyAuditChain(file);
    assert.equal(check.ok, false);
    assert.ok(check.errors.some((message) => message.includes('hash mismatch')));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('trusted runner serves signed verdicts, rejects bad auth, and gates merges', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-trusted-test-'));
  let service = null;
  try {
    const repo = path.join(root, 'repo');
    await fs.mkdir(repo);
    await run('git', ['init'], { cwd: repo });
    await run('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo });
    await run('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\n', 'utf8');
    await run('git', ['add', 'a.txt'], { cwd: repo });
    await run('git', ['commit', '-m', 'base'], { cwd: repo });
    const { stdout } = await run('git', ['rev-parse', 'HEAD'], { cwd: repo });
    const commit = stdout.trim();

    const keys = generateSigningKeys();
    const keyFile = path.join(root, 'signing.pem');
    await fs.writeFile(keyFile, keys.privateKey, 'utf8');
    const plan = normalizePlan({
      id: 'app',
      checks: [{ id: 'ok', required: true, timeoutMs: 15_000, argv: [process.execPath, '-e', 'process.exit(0)'] }],
    }).plan;
    const token = 'test-token';
    service = await startTrustedService({
      port: 0,
      token,
      config: {
        baseDir: root,
        token,
        signing: { privateKeyPath: keyFile },
        storeDir: path.join(root, 'store'),
        auditFile: path.join(root, 'audit.jsonl'),
        projects: {
          app: { repo, plan, expectedPlanHash: planHash(plan) },
          boxed: { repo, plan, isolation: 'docker' },
        },
      },
    });
    assert.equal((await fetch(new URL('/health', service.url))).status, 200);
    const post = (body, auth = token) => fetch(new URL('/verify', service.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(auth === null ? {} : { authorization: `Bearer ${auth}` }) },
      body: JSON.stringify(body),
    });
    assert.equal((await post({ project: 'app', commit }, null)).status, 401);
    assert.equal((await post({ project: 'app', commit: '0'.repeat(40) })).status, 404);
    const boxed = await post({ project: 'boxed', commit });
    assert.equal(boxed.status, 503);
    assert.equal((await boxed.json()).code, 'ISOLATION_UNAVAILABLE');

    const response = await post({ project: 'app', commit });
    assert.equal(response.status, 200);
    const { verdict } = await response.json();
    assert.equal(verdict.status, 'pass');
    assert.equal(verdict.vcs.commit, commit);
    assert.equal(verdict.vcs.dirty, false);
    assert.equal(verdict.provenance.runner, 'trusted-service');
    assert.equal(verifyVerdict(verdict, keys.publicKey), true);
    assert.equal(verifyEvidenceManifest(verdict).ok, true);
    assert.equal((await verifyAuditChain(path.join(root, 'audit.jsonl'))).entries, 1);
    await fs.access(path.join(root, 'store', 'latest.json'));
    await fs.access(path.join(root, 'store', 'manifest.json'));

    const gate = evaluateMergeGate(verdict, { commit, publicKeyPem: keys.publicKey, requireTrusted: true });
    assert.equal(gate.allow, true, gate.reasons.join('; '));
    assert.equal(evaluateMergeGate(verdict, { commit: 'b'.repeat(40), publicKeyPem: keys.publicKey }).allow, false);
    const dirty = { ...verdict, vcs: { ...verdict.vcs, dirty: true } };
    assert.ok(evaluateMergeGate(dirty, { commit, publicKeyPem: keys.publicKey }).reasons.some((r) => r.startsWith('clean:')));
    const unsigned = unsignedVerdict();
    assert.ok(evaluateMergeGate(unsigned, { commit: 'a'.repeat(40), publicKeyPem: keys.publicKey }).reasons.some((r) => r.startsWith('signature:')));
  } finally {
    if (service !== null) await service.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('merge gate refuses a host-run verdict when a trusted runner is required', () => {
  const hostVerdict = unsignedVerdict({ provenance: collectProvenance({ runner: 'host' }) });
  const result = evaluateMergeGate(hostVerdict, { commit: 'a'.repeat(40), requireTrusted: true });
  assert.equal(result.allow, false);
  assert.ok(result.reasons.some((reason) => reason.startsWith('trusted-runner:')));
});

test('trusted runner refuses tampered hidden assets and plan mismatches', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-trusted-neg-'));
  try {
    const repo = path.join(root, 'repo');
    await fs.mkdir(repo);
    await run('git', ['init'], { cwd: repo });
    await run('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo });
    await run('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\n', 'utf8');
    await run('git', ['add', 'a.txt'], { cwd: repo });
    await run('git', ['commit', '-m', 'base'], { cwd: repo });
    const commit = (await run('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();
    const plan = normalizePlan({ id: 'p', checks: [{ id: 'ok', argv: [process.execPath, '-e', 'process.exit(0)'], required: true }] }).plan;

    await assert.rejects(
      runTrustedVerification({ config: { baseDir: root, projects: { p: { repo, plan: { ...plan, checks: [] }, expectedPlanHash: planHash(plan) } } }, project: 'p', commit }),
      (error) => error.code === 'INVALID_PLAN' || error.code === 'PLAN_HASH_MISMATCH',
    );
    const asset = path.join(root, 'hidden.mjs');
    await fs.writeFile(asset, 'process.exit(0)\n', 'utf8');
    await fs.writeFile(asset, 'process.exit(1)\n', 'utf8');
    await assert.rejects(
      runTrustedVerification({
        config: { baseDir: root, projects: { p: { repo, plan, assets: [{ path: asset, sha256: 'f'.repeat(64) }] } } },
        project: 'p',
        commit,
      }),
      (error) => error.code === 'ASSET_INTEGRITY',
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
