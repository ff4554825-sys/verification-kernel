/**
 * Isolated Docker executor for the trusted verification service.
 *
 * Each registered check runs in a fresh, unprivileged, network-disabled
 * container from an image pinned by digest. Only the source worktree (/work)
 * and verified hidden-test assets (/assets, read-only) are mounted. The
 * service's signing key, config, home directory and Docker socket never are.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export class ExecutorError extends Error {
  constructor(message, code = 'EXECUTOR_ERROR') {
    super(message);
    this.name = 'ExecutorError';
    this.code = code;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate a project's executor registration. Everything is deny-by-default:
 * mutable image tags, root users, bridged networks and writable root
 * filesystems are rejected rather than corrected.
 * @returns `{ valid, errors }`.
 */
export function validateExecutorConfig(executor) {
  const errors = [];
  if (!isObject(executor)) return { valid: false, errors: ['executor must be an object'] };
  if (executor.runtime !== 'docker') errors.push('executor.runtime must be "docker"');
  if (typeof executor.image !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]*@sha256:[0-9a-f]{64}$/iu.test(executor.image)) {
    errors.push('executor.image must be pinned by digest (name@sha256:<64 hex>)');
  }
  if (typeof executor.user !== 'string' || !/^[1-9][0-9]*(?::[1-9][0-9]*)?$/u.test(executor.user)) {
    errors.push('executor.user must be a non-root numeric uid or uid:gid');
  }
  if (executor.network !== 'none') errors.push('executor.network must be "none"');
  if (executor.readOnlyRootfs !== true) errors.push('executor.readOnlyRootfs must be true');
  if (typeof executor.memory !== 'string' || !/^[1-9][0-9]*(b|k|m|g)$/iu.test(executor.memory)) {
    errors.push('executor.memory must be a size such as "256m"');
  }
  const cpus = typeof executor.cpus === 'number' ? executor.cpus : Number(executor.cpus);
  if (!Number.isFinite(cpus) || cpus <= 0 || cpus > 16) errors.push('executor.cpus must be between 0 and 16');
  if (!Number.isInteger(executor.pidsLimit) || executor.pidsLimit < 8 || executor.pidsLimit > 4096) {
    errors.push('executor.pidsLimit must be an integer between 8 and 4096');
  }
  if (!Number.isInteger(executor.timeoutMs) || executor.timeoutMs < 1_000 || executor.timeoutMs > 3_600_000) {
    errors.push('executor.timeoutMs must be an integer between 1000 and 3600000');
  }
  if (!Number.isInteger(executor.outputLimitBytes) || executor.outputLimitBytes < 4_096 || executor.outputLimitBytes > MAX_OUTPUT_BYTES) {
    errors.push('executor.outputLimitBytes must be an integer between 4096 and 16777216');
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Build `docker run` arguments. The argv is appended after the image, so no
 * shell ever interprets it. `workdir` is a container path (e.g. /work/sub).
 */
export function buildDockerRunArgs({ jobId, executor, workDir, assetsDir, argv, workdir = '/work' }) {
  if (typeof jobId !== 'string' || !/^vk-[a-z0-9-]{8,60}$/u.test(jobId)) throw new ExecutorError('invalid job id', 'INVALID_JOB');
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((part) => typeof part === 'string' && part !== '')) {
    throw new ExecutorError('argv must be a non-empty array of non-empty strings', 'INVALID_ARGV');
  }
  const check = validateExecutorConfig(executor);
  if (!check.valid) throw new ExecutorError(`invalid executor config: ${check.errors.join('; ')}`, 'INVALID_EXECUTOR');
  if (typeof workDir !== 'string' || workDir === '') throw new ExecutorError('workDir is required', 'INVALID_WORKDIR');
  if (typeof workdir !== 'string' || !workdir.startsWith('/work')) throw new ExecutorError('workdir must be under /work', 'INVALID_WORKDIR');
  return [
    'run', '--rm',
    '--name', jobId,
    '--pull=never',
    '--network', 'none',
    '--read-only',
    '--user', executor.user,
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--memory', executor.memory,
    '--cpus', String(executor.cpus),
    '--pids-limit', String(executor.pidsLimit),
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
    '-v', `${workDir}:/work:rw`,
    ...(typeof assetsDir === 'string' && assetsDir !== '' ? ['-v', `${assetsDir}:/assets:ro`] : []),
    '--workdir', workdir,
    '-e', 'HOME=/tmp',
    '-e', 'TMPDIR=/tmp',
    executor.image,
    ...argv,
  ];
}

export async function probeDocker() {
  try {
    await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 5_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function killContainer(jobId) {
  return new Promise((resolve) => {
    execFile('docker', ['rm', '-f', jobId], { timeout: 15_000, windowsHide: true }, () => resolve());
  });
}

/**
 * Run one check inside a fresh container.
 * @returns command evidence shaped like lib/exec.js results.
 */
export function runDockerCheck({ executor, jobId, workDir, assetsDir, argv, workdir = '/work', timeoutMs }) {
  return new Promise((resolve) => {
    const limit = executor.outputLimitBytes ?? 1_048_576;
    const effectiveTimeout = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : executor.timeoutMs;
    let args;
    try {
      args = buildDockerRunArgs({ jobId, executor, workDir, assetsDir, argv, workdir });
    } catch (error) {
      resolve({ exitCode: null, signal: null, stdout: '', stderr: '', durationMs: 0, timedOut: false, spillPaths: [], error: { name: error.name ?? 'Error', message: error.message } });
      return;
    }
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let overflowed = false;
    let killRequested = false;
    let settled = false;
    let grace = null;
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const cap = (current, chunk) => {
      const text = chunk.toString('utf8');
      if (Buffer.byteLength(current) + Buffer.byteLength(text) > limit) {
        overflowed = true;
        return current;
      }
      return current + text;
    };
    const kill = () => {
      // docker run forwards signals to the CLI, not to the container: remove by name.
      if (killRequested) return;
      killRequested = true;
      killContainer(jobId).catch(() => {});
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
      grace = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve({
            exitCode: null, signal: null, stdout, stderr, timedOut: true, spillPaths: [],
            durationMs: Math.max(0, Date.now() - startedAt),
            error: { name: 'Timeout', message: `container did not stop within ${effectiveTimeout}ms` },
          });
        }
      }, 20_000);
      if (typeof grace.unref === 'function') grace.unref();
    }, Math.max(1, effectiveTimeout));
    const onData = (which) => (chunk) => {
      if (which === 'stdout') stdout = cap(stdout, chunk);
      else stderr = cap(stderr, chunk);
      if (overflowed) kill();
    };
    child.stdout.on('data', onData('stdout'));
    child.stderr.on('data', onData('stderr'));
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace !== null) clearTimeout(grace);
      resolve({ ...result, durationMs: Math.max(0, Date.now() - startedAt), spillPaths: [] });
    };
    child.on('error', (error) => {
      finish({ exitCode: null, signal: null, stdout, stderr, timedOut, error: { name: error?.name ?? 'Error', message: error?.message ?? String(error) } });
    });
    child.on('close', (code, signal) => {
      const exitCode = Number.isInteger(code) ? code : null;
      let error = null;
      if (overflowed) error = { name: 'OutputLimitExceeded', message: `output exceeded ${limit} bytes` };
      else if (timedOut) error = { name: 'Timeout', message: `check exceeded ${effectiveTimeout}ms` };
      else if (exitCode === 125 || exitCode === 126 || exitCode === 127) {
        error = { name: 'DockerRunError', message: stderr.slice(-500).trim() || `docker run exited ${exitCode}` };
      }
      finish({
        exitCode: timedOut || overflowed ? null : exitCode,
        signal: typeof signal === 'string' ? signal : null,
        stdout,
        stderr,
        timedOut: timedOut || overflowed,
        error,
      });
    });
  });
}

/** Copy verified assets to a private directory and re-hash the copies. */
export async function stageAssets(assets, configBaseDir, assetsDir) {
  await fs.mkdir(assetsDir, { recursive: true });
  const staged = [];
  for (const asset of Array.isArray(assets) ? assets : []) {
    const source = path.isAbsolute(asset.path) ? asset.path : path.resolve(configBaseDir ?? process.cwd(), asset.path);
    const name = typeof asset.name === 'string' && asset.name !== '' ? asset.name : path.basename(source);
    if (!/^[A-Za-z0-9._-]+$/u.test(name) || name === '.' || name === '..') {
      throw new ExecutorError(`invalid asset name: ${name}`, 'INVALID_ASSET_NAME');
    }
    const target = path.join(assetsDir, name);
    const data = await fs.readFile(source);
    await fs.writeFile(target, data);
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update(await fs.readFile(target)).digest('hex');
    if (hash !== asset.sha256) throw new ExecutorError(`asset hash changed while staging: ${name}`, 'ASSET_INTEGRITY');
    staged.push({ name, containerPath: `/assets/${name}` });
  }
  return staged;
}

/**
 * Make the temporary worktree usable by the container's non-root UID.
 * Only the disposable checkout is touched: directories become 0777 and
 * regular files 0666/0777 (executable bit preserved). Symlinks and .git
 * entries are never followed.
 */
export async function makeWorktreeAccessible(root) {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    await fs.chmod(dir, 0o777);
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const target = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(target);
      } else if (entry.isFile()) {
        const stat = await fs.lstat(target);
        await fs.chmod(target, (stat.mode & 0o111) !== 0 ? 0o777 : 0o666);
      }
    }
  }
}
