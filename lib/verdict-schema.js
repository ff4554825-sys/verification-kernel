/** Hand-rolled validator for the verdict schema (no external dependency). */

export const VERDICT_STATUSES = Object.freeze(['pass', 'fail', 'unknown', 'flaky', 'ask']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Validate the fields merge gates and downstream tools rely on.
 * @returns `{ valid, errors }`.
 */
export function validateVerdict(value) {
  const errors = [];
  if (!isObject(value)) return { valid: false, errors: ['verdict must be an object'] };
  if (typeof value.id !== 'string' || value.id === '') errors.push('id must be a non-empty string');
  if (typeof value.planHash !== 'string') errors.push('planHash must be a string');
  if (!VERDICT_STATUSES.includes(value.status)) errors.push(`status must be one of ${VERDICT_STATUSES.join('|')}`);
  if (typeof value.reason !== 'string') errors.push('reason must be a string');
  if (!Array.isArray(value.checks)) errors.push('checks must be an array');
  else {
    for (const [index, check] of value.checks.entries()) {
      if (!isObject(check)) {
        errors.push(`checks[${index}] must be an object`);
        continue;
      }
      if (typeof check.id !== 'string' || check.id === '') errors.push(`checks[${index}].id must be a non-empty string`);
      if (!VERDICT_STATUSES.includes(check.status)) errors.push(`checks[${index}].status must be one of ${VERDICT_STATUSES.join('|')}`);
      if (check.required !== undefined && typeof check.required !== 'boolean') errors.push(`checks[${index}].required must be a boolean`);
    }
  }
  if (value.vcs !== undefined) {
    if (!isObject(value.vcs) || typeof value.vcs.commit !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/u.test(value.vcs.commit)) {
      errors.push('vcs.commit must be a 40 or 64 character lowercase hex string');
    } else if (value.vcs.dirty !== null && typeof value.vcs.dirty !== 'boolean') {
      errors.push('vcs.dirty must be a boolean or null');
    }
  }
  if (value.evidenceManifestHash !== undefined && !/^[0-9a-f]{64}$/u.test(String(value.evidenceManifestHash))) {
    errors.push('evidenceManifestHash must be a sha256 hex string');
  }
  return { valid: errors.length === 0, errors };
}
