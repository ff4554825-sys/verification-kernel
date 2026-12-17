/** Node child-process runner used by the CLI, tests, and golden benchmark. */

import { spawn } from 'node:child_process';

const CAPTURE_LIMIT = 200_000;

/**
 * Environment handed to verification checks.
 *
 * The runner used to spread `process.env`, so every check inherited host
 * credentials (GITHUB_TOKEN, AWS_*, OPENAI_API_KEY, ...). Checks execute
 * agent-written code, so inheritance is a credential leak, not a convenience.
 * Only what interpreters and toolchains need to start is forwarded. Extra
 * names can be passed explicitly through `options.env` by a trusted caller.
 */
export const DEFAULT_ENV_ALLOW = Object.freeze([
  // POSIX
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'TMPDIR',
  // Windows
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'TEMP', 'TMP', 'SYSTEMDRIVE',
  'NUMBER_OF_PROCESSORS', 'OS', 'PROCESSOR_ARCHITECTURE',
]);

const DEFAULT_ENV_ALLOW_SET = new Set(DEFAULT_ENV_ALLOW);

/** Build the child environment: allowlist only, never the full host env. */
export function buildChildEnv({ source = process.env, check, attempt = 0, planId, extra = {} } = {}) {
  const env = {};
  for (const key of DEFAULT_ENV_ALLOW_SET) {
    if (typeof source[key] === 'string') env[key] = source[key];
  }
  if (extra !== null && typeof extra === 'object') {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) env[key] = value;
    }
  }
  if (typeof check?.id === 'string') env.VERIFICATION_CHECK_ID = check.id;
  env.VERIFICATION_ATTEMPT = String(attempt);
  if (typeof planId === 'string' && planId !== '') env.VERIFICATION_PLAN_ID = planId;
  return env;
}

function appendCapped(current, chunk) {
  if (current.length >= CAPTURE_LIMIT) return current;
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  return current + text.slice(0, CAPTURE_LIMIT - current.length);
}

/**
 * Run one check as an argv process.
 * @param check - normalized check.
 * @param options - `{ cwd, timeoutMs?, signal?, attempt?, planId? }`.
 * @returns command evidence for the kernel.
 */
export function runCommand(check, options = {}) {
  const cwd = typeof options.cwd === 'string' ? options.cwd : process.cwd();
  const timeoutMs = Number.isInteger(options.timeoutMs) ? options.timeoutMs : check.timeoutMs;
  const signal = options.signal;
  const argv = Array.isArray(check.argv) ? check.argv : [];
  if (argv.length === 0) {
    return Promise.resolve({
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      timedOut: false,
      spillPaths: [],
      error: { name: 'InvalidArgv', message: 'check.argv is empty' },
    });
  }
  const program = argv[0] === 'node' ? process.execPath : argv[0];
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let forceTimer = null;
    let child = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (forceTimer !== null) clearTimeout(forceTimer);
      if (signal !== undefined && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      resolve({ ...result, durationMs: Math.max(0, Date.now() - startedAt) });
    };

    const useGroup = process.platform !== 'win32';
    // `child.kill()` only reaches the direct child. A check that starts a
    // server or worker tree leaves it running after a timeout. On POSIX the
    // runner owns a new process group (detached: true) and signals the group;
    // on Windows taskkill /T walks the tree.
    const kill = (name) => {
      const pid = child?.pid;
      if (useGroup && Number.isInteger(pid)) {
        try {
          process.kill(-pid, name);
          return;
        } catch (error) {
          if (error?.code !== 'ESRCH') {
            try {
              child.kill(name);
            } catch {
              /* the process may already be gone */
            }
          }
          return;
        }
      }
      if (process.platform === 'win32' && Number.isInteger(pid)) {
        try {
          const helper = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          helper.on('error', () => {
            try {
              child.kill(name);
            } catch {
              /* the process may already be gone */
            }
          });
        } catch {
          /* fall through to the direct child */
        }
        return;
      }
      try {
        child?.kill(name);
      } catch {
        /* the process may already be gone */
      }
    };

    let terminationRequested = false;
    const onAbort = () => {
      if (terminationRequested) return;
      terminationRequested = true;
      kill('SIGTERM');
      // Do not rely on the direct child remaining alive during the grace
      // period. A descendant may ignore SIGTERM after its parent exits.
      forceTimer = setTimeout(() => kill('SIGKILL'), 2_000);
      if (typeof forceTimer.unref === 'function') forceTimer.unref();
    };

    try {
      // A check can tell a first attempt from a retry. Without this the only
      // place that knew was the caller, which is exactly what
      // stop_hook_active exists to avoid in Claude Code.
      const attempt = Number.isInteger(options.attempt) && options.attempt >= 0 ? options.attempt : 0;
      const env = buildChildEnv({ check, attempt, planId: options.planId, extra: options.env });
      child = spawn(program, argv.slice(1), {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: useGroup,
      });
    } catch (error) {
      finish({
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        timedOut: false,
        spillPaths: [],
        error: { name: error?.name ?? 'Error', message: error?.message ?? String(error) },
      });
      return;
    }

    child.stdout?.on('data', (chunk) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendCapped(stderr, chunk);
    });
    timer = setTimeout(() => {
      timedOut = true;
      onAbort();
    }, Math.max(1, timeoutMs));
    if (signal !== undefined) {
      if (signal.aborted === true) onAbort();
      else if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', (error) => {
      finish({
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        spillPaths: [],
        error: { name: error?.name ?? 'Error', message: error?.message ?? String(error) },
      });
    });
    child.on('close', (exitCode, signalName) => {
      // The process-group leader can exit while descendants remain alive.
      // Once the leader closes after an abort/timeout, force-kill the original
      // group before resolving. Clearing the grace timer in finish() alone
      // would otherwise let SIGTERM-resistant grandchildren escape.
      if (terminationRequested) {
        if (forceTimer !== null) {
          clearTimeout(forceTimer);
          forceTimer = null;
        }
        kill('SIGKILL');
      }
      finish({
        exitCode: Number.isInteger(exitCode) ? exitCode : null,
        signal: typeof signalName === 'string' ? signalName : null,
        stdout,
        stderr,
        timedOut,
        spillPaths: [],
        error: null,
      });
    });
  });
}
