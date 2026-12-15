/** Provenance of a verification run: which runner produced the verdict, on what environment. */

import os from 'node:os';
import process from 'node:process';

/**
 * @param options - `{ runner?: 'host'|'trusted-service'|'wsl', isolation?: string, now? }`.
 *                  Environment values are never copied; only non-secret facts.
 */
export function collectProvenance({ runner = 'host', isolation = 'none', now = Date.now } = {}) {
  return {
    runner,
    isolation,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    capturedAt: now(),
  };
}
