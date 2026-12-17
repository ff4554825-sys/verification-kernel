/**
 * Trusted verification service entry point.
 *
 * This build deliberately fails closed: no isolated executor is integrated
 * here yet, and host-run tests could read the service's signing key.
 */

import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { normalizePlan, planHash } from './kernel.js';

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
 * hash and hidden-test asset hashes); the caller only supplies the project
 * id and commit. Execution is refused until a real sandbox executor is wired
 * in, because a Git worktree is not an OS security boundary.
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
  const expectedHash = planHash(normalized.plan);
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
  if (isolation !== 'docker') {
    throw new TrustedServiceError(`unsupported isolation: ${isolation}`, 'INVALID_ISOLATION', 400);
  }

  // Do not claim a trusted result until a real isolated executor is wired in.
  // The current Docker/WSL helper is for patch testing and is not an executor
  // for this service's registered hidden-test plans.
  const docker = options.dockerAvailable ?? await probeDocker();
  throw new TrustedServiceError(
    docker ? 'Docker is available but the trusted-service Docker executor is not implemented' : 'Docker sandbox is unavailable',
    'ISOLATION_UNAVAILABLE',
    503,
  );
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
