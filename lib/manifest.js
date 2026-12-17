/** Evidence manifest: a hash-sealed summary of what the verdict actually proves. */

import { hashValue } from './kernel.js';

export const MANIFEST_SCHEMA = 1;

/** Deterministic manifest derived only from verdict fields (no wall-clock, no paths). */
export function buildEvidenceManifest(verdict) {
  const checks = (Array.isArray(verdict?.checks) ? verdict.checks : []).map((check) => ({
    id: check.id,
    required: check.required !== false,
    status: check.status,
    exitCode: typeof check.exitCode === 'number' ? check.exitCode : null,
    signal: typeof check.signal === 'string' ? check.signal : null,
    timedOut: check.timedOut === true,
    attempts: Number.isInteger(check.attempts) ? check.attempts : 1,
    durationMs: Number.isFinite(check.durationMs) ? check.durationMs : 0,
    evidenceHash: hashValue({
      id: check.id,
      status: check.status,
      exitCode: typeof check.exitCode === 'number' ? check.exitCode : null,
      stdout: typeof check.stdout === 'string' ? check.stdout : '',
      stderr: typeof check.stderr === 'string' ? check.stderr : '',
      error: check.error ?? null,
    }),
  }));
  return {
    schema: MANIFEST_SCHEMA,
    verdictId: verdict?.id ?? 'verification',
    planHash: verdict?.planHash ?? '',
    commit: verdict?.vcs?.commit ?? null,
    dirty: verdict?.vcs?.dirty ?? null,
    coverage: verdict?.coverage !== null && typeof verdict?.coverage === 'object'
      ? {
          planned: Number.isInteger(verdict.coverage.planned) ? verdict.coverage.planned : null,
          ran: Number.isInteger(verdict.coverage.ran) ? verdict.coverage.ran : null,
          skipped: Array.isArray(verdict.coverage.skipped)
            ? verdict.coverage.skipped.map((entry) => ({
                id: typeof entry?.id === 'string' ? entry.id : '',
                required: entry?.required === true,
                reason: typeof entry?.reason === 'string' ? entry.reason : '',
              }))
            : [],
          partial: verdict.coverage.partial === true,
        }
      : null,
    status: verdict?.status ?? 'unknown',
    startedAt: verdict?.startedAt ?? null,
    finishedAt: verdict?.finishedAt ?? null,
    checks,
  };
}

export function manifestHash(manifest) {
  return hashValue(manifest);
}

/** Attach the manifest hash before signing so the signature covers the evidence list. */
export function withEvidenceManifestHash(verdict) {
  const manifest = buildEvidenceManifest(verdict);
  return { ...verdict, evidenceManifestHash: manifestHash(manifest) };
}

/** Recompute the manifest from the verdict and compare it with the sealed hash. */
export function verifyEvidenceManifest(verdict) {
  if (verdict === null || typeof verdict !== 'object') return { ok: false, reason: 'verdict missing' };
  if (typeof verdict.evidenceManifestHash !== 'string' || verdict.evidenceManifestHash === '') {
    return { ok: false, reason: 'evidenceManifestHash missing' };
  }
  const manifest = buildEvidenceManifest(verdict);
  const actual = manifestHash(manifest);
  if (actual !== verdict.evidenceManifestHash) {
    return { ok: false, reason: 'evidence manifest hash mismatch', expected: verdict.evidenceManifestHash, actual };
  }
  return { ok: true, manifest, hash: actual };
}
