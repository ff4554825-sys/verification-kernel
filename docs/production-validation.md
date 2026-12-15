# Production validation (local run, 2026-12-16, Android proot host)

This is a local validation log, not a production certification. All commands
were run on the developer host (Android / Ubuntu 24.04 proot, Node v24.22.3).

## Test suite

`node --test test/all.test.js` → **exit 0**: 205 tests, 199 pass, 0 fail, 6 skipped. Six tests are skipped because Docker and WSL2
are not available on this host (same skips as before the 2.0 work).

## Red team

`node bin/redteam.js` → **10/10 attacks blocked, 0 survived** (see
`docs/red-team.md`).

## Concurrency soak

`node scripts/soak.mjs` (24 requests, 4 in flight, real trusted-runner HTTP
requests against a temp git repo):

```json
{
  "requests": 24, "concurrency": 4,
  "passed": 24, "failed": 0, "signedAndSealed": 24,
  "elapsedMs": 2518, "p50Ms": 380, "p95Ms": 471,
  "auditChain": { "ok": true, "entries": 24 }
}
```

The first soak run exposed a real bug: concurrent appends raced the audit
chain (`ok: false`). `lib/audit-store.js` now serializes appends per file
within the process; the rerun above is chain-clean.

## Discriminative power (from the existing golden benchmark)

- Golden benchmark: visible-only false accept **20/40 (50%)** vs full policy
  **0/40** — hidden checks, not the test runner, carry the discrimination.
- SWE-bench subset: 10 SymPy tasks — 2 clean, 6 fixed-but-noisy, 2
  unreproducible; pre-gold escape rate **20%**.

## Not validated here

- Real Docker/WSL isolation run (`runTestPatchDocker`, `runTestPatchWsl`,
  `verify-wsl`): 6 skipped tests; container flags are unit-tested only.
- KMS/HSM signing, remote immutable audit storage, multi-process audit writers.
- Agent integration templates under `integrations/` (not exercised by tests).
