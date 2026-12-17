/** Merge gate: decide from a verdict alone whether a commit may be merged. */

import { verifyVerdict } from './sign.js';
import { verifyEvidenceManifest } from './manifest.js';
import { validateVerdict } from './verdict-schema.js';

/**
 * @param verdict - parsed verdict object.
 * @param options - `{ commit, requireCommit?, requireClean?, publicKeyPem?,
 *                    requireSigned?, requireTrusted?, expectedPlanHash? }`.
 * @returns `{ allow, reasons, checks }`.
 */
export function evaluateMergeGate(verdict, options = {}) {
  const {
    commit = null,
    requireCommit = true,
    requireClean = true,
    publicKeyPem = null,
    requireSigned = false,
    requireTrusted = false,
    requireFullCoverage = true,
    expectedPlanHash = null,
  } = options;
  const checks = [];
  const add = (id, ok, detail = '') => checks.push({ id, ok, detail });
  const schema = validateVerdict(verdict);
  add('schema', schema.valid, schema.valid ? 'ok' : schema.errors.join('; '));
  if (!schema.valid) {
    return { allow: false, reasons: checks.filter((entry) => !entry.ok).map((entry) => `${entry.id}: ${entry.detail}`), checks };
  }
  add('status', verdict.status === 'pass', `status=${verdict.status}`);
  if (requireFullCoverage || requireTrusted) {
    const coverage = verdict.coverage;
    const skipped = Array.isArray(coverage?.skipped) ? coverage.skipped : null;
    const requiredSkipped = skipped?.filter((entry) => entry?.required === true) ?? null;
    const complete = coverage !== null
      && typeof coverage === 'object'
      && Number.isInteger(coverage.planned)
      && Number.isInteger(coverage.ran)
      && coverage.ran === verdict.checks.length
      && coverage.planned === coverage.ran + (skipped?.length ?? -1)
      && coverage.partial === false
      && skipped !== null
      && requiredSkipped.length === 0;
    add('coverage', complete, complete
      ? `ran ${coverage.ran}/${coverage.planned}; no required checks skipped`
      : 'full required-check coverage is missing, inconsistent, or partial');
  }
  if (requireCommit) {
    const verdictCommit = verdict.vcs?.commit ?? null;
    add('commit', commit !== null && verdictCommit === commit, commit === null ? 'expected commit was not provided' : `verdict=${verdictCommit ?? 'none'} expected=${commit}`);
  }
  if (requireClean) add('clean', verdict.vcs?.dirty === false, `dirty=${verdict.vcs?.dirty}`);
  const manifest = verifyEvidenceManifest(verdict);
  add('evidence-manifest', manifest.ok, manifest.ok ? manifest.hash : manifest.reason);
  if (expectedPlanHash !== null) add('plan-hash', verdict.planHash === expectedPlanHash, `verdict=${verdict.planHash} expected=${expectedPlanHash}`);
  if (requireTrusted) add('trusted-runner', verdict.provenance?.runner === 'trusted-service', `runner=${verdict.provenance?.runner ?? 'none'}`);
  // A provenance string is self-asserted JSON, not an identity proof.
  // Requiring a trusted runner therefore always requires cryptographic
  // verification against an explicitly configured public key.
  const signatureRequired = requireSigned || requireTrusted;
  if (publicKeyPem !== null) {
    const valid = verifyVerdict(verdict, publicKeyPem);
    add('signature', valid, valid ? 'valid' : 'invalid or missing signature');
  } else if (signatureRequired) {
    add('signature', false, requireTrusted
      ? 'trusted runner requires a configured public key'
      : 'signature required but no public key provided');
  } else {
    add('signature', true, 'not required');
  }
  const reasons = checks.filter((entry) => !entry.ok).map((entry) => `${entry.id}: ${entry.detail}`);
  return { allow: reasons.length === 0, reasons, checks };
}
