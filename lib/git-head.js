/**
 * Git state used to bind a verdict to the code that was checked.
 *
 * A PASS on commit A says nothing about commit B. The kernel records this
 * object in the verdict and the adapter can require it to match a commit.
 */

import { execFile } from 'node:child_process';

function run(gitPath, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    execFile(gitPath, args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve({ ok: error === null, stdout: typeof stdout === 'string' ? stdout : '' });
    });
  });
}

/**
 * @returns `{ commit, dirty }` or `null` when `cwd` is not a git work tree
 *          with at least one commit.
 */
export async function readGitState(cwd, { gitPath = 'git', timeoutMs = 5_000 } = {}) {
  if (typeof cwd !== 'string' || cwd === '') return null;
  const head = await run(gitPath, ['rev-parse', '--verify', 'HEAD'], cwd, timeoutMs);
  const commit = head.stdout.trim();
  if (!head.ok || !/^[0-9a-f]{40}([0-9a-f]{24})?$/u.test(commit)) return null;
  const status = await run(gitPath, ['status', '--porcelain', '--untracked-files=no'], cwd, timeoutMs);
  return { commit, dirty: status.ok ? status.stdout.trim() !== '' : null };
}
