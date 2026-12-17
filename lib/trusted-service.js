/**
 * Trusted verification service.
 *
 * Control plane: validates project registration, hidden-asset hashes, plan
 * hash and commit; runs every check in a disposable Docker container (pinned
 * image digest, non-root, no network, read-only rootfs); signs the verdict on
 * the host, where the execution plane cannot reach the signing key.
 *
 * Host isolation is refused: a worktree is not an OS security boundary.
 */

import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { normalizePlan, runPlan, planHash, hashValue } from './kernel.js';
import { validateExecutorConfig, runDockerCheck, probeDocker, stageAssets, makeWorktreeAccessible } from './docker-executor.js';
import { withEvidenceManifestHash } from './manifest.js';
import { collectProvenance } from './provenance.js';
import { signVerdict } from './sign.js';
import { writeVerdictArtifacts } from './artifacts.js';
import { appendAuditRecord } from './audit-store.js';

const execFileAsync = promisify(execFile);
const BODY_LIMIT = 64 * 1024;

export class TrustedServiceError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.name = 'TrustedServiceError';
    this.code = code;
    this.status = status;
  }
}

async function git(args, cwd) {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout: 30_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

function resolvePath(config, value) {
  return path.isAbsolute(value) ? value : path.resolve(config.baseDir ?? process.cwd(), value);
}

async function sha256File(file) {
  try {
    const data = await fs.readFile(file);
    return createHash('sha256').update(data).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Verify one commit from a trusted project registration.
 *
 * Trusted inputs come from the service config (repo path, plan, expected plan
 * hash, hidden-test asset hashes, executor policy); the caller only supplies
 * the project id and commit.
 */
export async function runTrustedVerification({ config, project, commit, options = {} }) {
  if (config === null || typeof config !== 'object' || typeof config.projects !== 'object') {
    throw new TrustedServiceError('service config has no projects', 'INVALID_CONFIG', 500);
  }
  const proj = config.projects?.[project];
  if (proj === undefined || proj === null) throw new TrustedServiceError(`unknown project: ${project}`, 'UNKNOWN_PROJECT', 404);
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/u.test(commit)) {
    throw new TrustedServiceError('commit must be a full hex SHA', 'INVALID_COMMIT', 400);
  }

  for (const asset of Array.isArray(proj.assets) ? proj.assets : []) {
    if (typeof asset?.path !== 'string' || typeof asset?.sha256 !== 'string') {
      throw new TrustedServiceError('invalid asset registration', 'INVALID_CONFIG', 500);
    }
    const actual = await sha256File(resolvePath(config, asset.path));
    if (actual === null || actual !== asset.sha256) {
      throw new TrustedServiceError(`integrity check failed for asset ${path.basename(asset.path)}`, 'ASSET_INTEGRITY', 409);
    }
  }

  const normalized = normalizePlan(proj.plan);
  if (normalized.plan === null) throw new TrustedServiceError(`invalid trusted plan: ${normalized.errors.join('; ')}`, 'INVALID_PLAN', 500);
  const plan = normalized.plan;
  const expectedHash = planHash(plan);
  if (typeof proj.expectedPlanHash === 'string' && proj.expectedPlanHash !== '' && proj.expectedPlanHash !== expectedHash) {
    throw new TrustedServiceError('trusted plan does not match its registered hash', 'PLAN_HASH_MISMATCH', 409);
  }

  const isolation = proj.isolation ?? 'host';
  if (isolation === 'host') {
    // Worktrees are not security sandboxes. A test process running as this
    // service's OS user can read its files, including the signing private key.
    throw new TrustedServiceError(
      'host isolation is unsafe for trusted verification; test code could access service files and signing keys',
      'UNSAFE_HOST_ISOLATION',
      503,
    );
  }
  if (isolation !== 'docker') throw new TrustedServiceError(`unsupported isolation: ${isolation}`, 'INVALID_ISOLATION', 400);

  // `options.executeCheck` is an in-process test seam only; HTTP callers can
  // never supply it. Without it, a real Docker daemon is mandatory.
  const injected = typeof options.executeCheck === 'function';
  if (!injected) {
    const available = options.dockerAvailable ?? await probeDocker();
    if (!available) throw new TrustedServiceError('Docker sandbox is unavailable', 'ISOLATION_UNAVAILABLE', 503);
  }
  const executorCheck = validateExecutorConfig(proj.executor);
  if (!executorCheck.valid) {
    throw new TrustedServiceError(`invalid executor config: ${executorCheck.errors.join('; ')}`, 'INVALID_EXECUTOR', 500);
  }
  const executor = proj.executor;

  const repo = path.resolve(resolvePath(config, proj.repo ?? ''));
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-trusted-'));
  const worktree = path.join(tmpRoot, 'work');
  const assetsDir = path.join(tmpRoot, 'assets');
  try {
    try {
      await git(['-C', repo, 'worktree', 'add', '--detach', worktree, commit]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TrustedServiceError(`cannot check out commit: ${message.split('\n')[0]}`, 'CHECKOUT_FAILED', 404);
    }
    const head = (await git(['-C', worktree, 'rev-parse', 'HEAD'])).trim();
    if (head !== commit) throw new TrustedServiceError('checked out commit does not match the requested commit', 'COMMIT_MISMATCH', 409);
    // The container runs as an unprivileged UID; let it write this disposable
    // checkout without touching the host repository.
    await makeWorktreeAccessible(worktree);

    // Copy hidden assets to a private directory and re-verify the copies so a
    // file changed after the first check cannot reach the sandbox.
    try {
      await stageAssets(proj.assets, config.baseDir, assetsDir);
    } catch (error) {
      const code = error?.code === 'ASSET_INTEGRITY' ? 'ASSET_INTEGRITY' : 'INVALID_CONFIG';
      const status = code === 'ASSET_INTEGRITY' ? 409 : 500;
      throw new TrustedServiceError(error instanceof Error ? error.message : String(error), code, status);
    }

    const runPlanCommand = async (check, runOptions) => {
      const cwd = runOptions.cwd ?? worktree;
      const rel = path.relative(worktree, cwd).split(path.sep).join('/');
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return { exitCode: null, signal: null, stdout: '', stderr: '', durationMs: 0, timedOut: false, spillPaths: [], error: { name: 'InvalidCwd', message: 'check cwd escapes the worktree' } };
      }
      const workdir = rel === '' ? '/work' : `/work/${rel}`;
      const timeoutMs = Math.min(Number.isInteger(runOptions.timeoutMs) ? runOptions.timeoutMs : executor.timeoutMs, executor.timeoutMs);
      const jobId = `vk-${randomUUID()}`;
      if (injected) {
        return options.executeCheck(check, { argv: check.argv, workdir, workDir: worktree, assetsDir, executor, timeoutMs, jobId });
      }
      return runDockerCheck({ executor, jobId, workDir: worktree, assetsDir, argv: check.argv, workdir, timeoutMs });
    };

    let verdict = await runPlan(plan, {
      cwd: worktree,
      runCommand: runPlanCommand,
      vcs: { commit, dirty: false },
    });
    verdict = withEvidenceManifestHash({
      ...verdict,
      provenance: {
        ...collectProvenance({ runner: 'trusted-service', isolation: 'docker' }),
        ...(injected ? {} : { executor: { runtime: 'docker', image: executor.image } }),
      },
    });
    const privateKeyPath = config.signing?.privateKeyPath;
    if (typeof privateKeyPath === 'string' && privateKeyPath !== '') {
      const pem = await fs.readFile(resolvePath(config, privateKeyPath), 'utf8');
      verdict = signVerdict(verdict, pem);
    }
    if (typeof config.storeDir === 'string' && config.storeDir !== '') {
      const artifacts = await writeVerdictArtifacts(config.baseDir ?? process.cwd(), verdict, { dir: resolvePath(config, config.storeDir) });
      if (artifacts !== null) verdict = { ...verdict, artifactPath: artifacts.latest };
    }
    if (typeof config.auditFile === 'string' && config.auditFile !== '') {
      await appendAuditRecord(resolvePath(config, config.auditFile), {
        type: 'verdict',
        project,
        commit,
        status: verdict.status,
        planHash: verdict.planHash,
        evidenceManifestHash: verdict.evidenceManifestHash,
        verdictHash: hashValue(verdict),
      });
    }
    return verdict;
  } finally {
    try {
      await git(['-C', repo, 'worktree', 'remove', '--force', worktree]);
    } catch {
      /* best-effort cleanup */
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

/** Load a config file and resolve relative paths against its directory. */
export async function loadServiceConfig(configPath) {
  const absolute = path.resolve(configPath);
  const config = JSON.parse(await fs.readFile(absolute, 'utf8'));
  return { ...config, baseDir: path.dirname(absolute) };
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new TrustedServiceError('request body too large', 'BODY_TOO_LARGE', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Start the HTTP runner. `POST /verify {project, commit}` with
 * `Authorization: Bearer <token>` returns a signed verdict. `GET /health` is open.
 */
export async function startTrustedService({ config, configPath, host = '127.0.0.1', port = 0, token, dockerAvailable } = {}) {
  const effective = configPath !== undefined ? await loadServiceConfig(configPath) : config;
  if (effective === null || typeof effective !== 'object') throw new Error('config or configPath is required');
  const authToken = token ?? effective.token ?? process.env.VK_RUNNER_TOKEN ?? null;
  const loopbackHosts = new Set(['127.0.0.1', '::1', 'localhost']);
  if (!loopbackHosts.has(host) && (typeof authToken !== 'string' || authToken.length < 32)) {
    throw new Error('a bearer token of at least 32 characters is required for non-loopback binding');
  }
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, { ok: true, service: 'trusted-verification-runner' });
        return;
      }
      if (req.method !== 'POST' || url.pathname !== '/verify') {
        sendJson(res, 404, { error: 'not found', code: 'NOT_FOUND' });
        return;
      }
      if (authToken !== null && req.headers.authorization !== `Bearer ${authToken}`) {
        sendJson(res, 401, { error: 'unauthorized', code: 'UNAUTHORIZED' });
        return;
      }
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (error) {
        if (error instanceof TrustedServiceError) throw error;
        throw new TrustedServiceError('request body must be JSON', 'INVALID_JSON', 400);
      }
      const verdict = await runTrustedVerification({
        config: effective,
        project: body?.project,
        commit: body?.commit,
        options: { ...(dockerAvailable === undefined ? {} : { dockerAvailable }) },
      });
      sendJson(res, 200, { verdict });
    } catch (error) {
      if (error instanceof TrustedServiceError) {
        sendJson(res, error.status, { error: error.message, code: error.code });
      } else {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error), code: 'INTERNAL' });
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;
  return {
    server,
    url: `http://${host}:${actualPort}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
