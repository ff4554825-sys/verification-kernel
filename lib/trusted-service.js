/** Trusted verification service: the only component allowed to issue a "trusted" verdict. */

import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { normalizePlan, runPlan, planHash, hashValue } from './kernel.js';
import { runCommand } from './exec.js';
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

async function probeDocker() {
  try {
    await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 5_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Verify one commit from a trusted project registration.
 *
 * Trusted inputs come from the service config (repo path, plan, expected plan
 * hash, hidden-test asset hashes, signing key); the caller only supplies the
 * project id and the commit. Workspace files cannot change the plan.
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
  const isolation = proj.isolation ?? 'host';
  if (isolation !== 'host') {
    // Never silently downgrade a project that asked for stronger isolation.
    const docker = options.dockerAvailable ?? await probeDocker();
    throw new TrustedServiceError(
      docker ? `isolation "${isolation}" is not executable in this runner build` : `isolation "${isolation}" requested but the sandbox is unavailable`,
      'ISOLATION_UNAVAILABLE',
      503,
    );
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

  const repo = path.resolve(resolvePath(config, proj.repo ?? ''));
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-trusted-'));
  const worktree = path.join(tmpRoot, 'work');
  try {
    try {
      await git(['-C', repo, 'worktree', 'add', '--detach', worktree, commit]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TrustedServiceError(`cannot check out commit: ${message.split('\n')[0]}`, 'CHECKOUT_FAILED', 404);
    }
    const head = (await git(['-C', worktree, 'rev-parse', 'HEAD'])).trim();
    if (head !== commit) throw new TrustedServiceError('checked out commit does not match the requested commit', 'COMMIT_MISMATCH', 409);

    let verdict = await runPlan(plan, {
      cwd: worktree,
      runCommand,
      vcs: { commit, dirty: false },
    });
    const privateKeyPath = config.signing?.privateKeyPath;
    verdict = withEvidenceManifestHash({
      ...verdict,
      provenance: collectProvenance({ runner: 'trusted-service', isolation: 'host' }),
    });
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
