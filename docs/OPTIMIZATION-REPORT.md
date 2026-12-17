# Verification Kernel — Optimization and Security Audit Report

## 1. Scope and reproducibility

- Input: uploaded `verification-kernel.zip`.
- Package version: `0.1.1`.
- Runtime: Node.js `v22.16.0`.
- Archive: 351 entries; approximately 1.15 MB uncompressed.
- JavaScript source files checked with `node --check`: 125.
- The ZIP does not contain `.git`; source commit SHA and repository history could not be verified.
- This report describes the uploaded snapshot and the working-copy changes, not changes published to GitHub.

## 2. Original baseline

Before modifying the working copy, `npm test` reported:

| Metric | Result |
|---|---:|
| Tests | 205 |
| Passed | 198 |
| Failed | 1 |
| Skipped | 6 |

The failing test was `a timed-out check takes its whole process group down`. The test used `process.kill(pid, 0)`, which treats a Linux zombie as an existing PID even though it is no longer executing. A separate adversarial reproduction exposed the deeper bug: a grandchild that ignored `SIGTERM` survived after its parent exited, because `finish()` cleared the force-kill timer.

## 3. Confirmed findings and changes

### VK-001 — Process-tree escape after timeout

**Severity:** High

**Evidence:** A grandchild registered a `SIGTERM` handler and continued a heartbeat after the parent process exited. It remained running more than two seconds after the timeout.

**Root cause:** The direct child's `close` event called `finish()`, which cleared the pending `SIGKILL` timer. The process-group leader exiting was incorrectly treated as proof that all descendants had exited.

**Change:** On timeout or abort, the runner now records that termination has started. If the direct child closes, it sends `SIGKILL` to the original process group before resolving. The hardening test and red-team scenario use a heartbeat and a SIGTERM-resistant descendant, avoiding the zombie false positive.

**Regression:** `a timed-out check kills SIGTERM-resistant descendants`.

### VK-002 — Self-asserted trusted provenance accepted

**Severity:** Critical

**Evidence:** A manually constructed unsigned verdict with `status=pass`, a matching commit, a valid evidence manifest and `provenance.runner="trusted-service"` was accepted by `evaluateMergeGate(..., { requireTrusted: true })`.

**Root cause:** The merge gate treated a JSON provenance string as sufficient identity evidence. Signature verification was optional unless the caller separately set `requireSigned` or passed a public key.

**Change:** `requireTrusted` now implies signature verification. If no public key is configured, the gate denies the verdict. A provenance string alone cannot establish trusted identity.

**Regression:** `merge gate does not trust a self-asserted trusted-service provenance field`.

### VK-003 — Signing private key readable by test code in Host mode

**Severity:** Critical

**Evidence:** A controlled test command read the Trusted Service's temporary Ed25519 private-key file from the same OS user's filesystem. The service subsequently signed the verdict.

**Root cause:** A Git Worktree isolates source-control state, not OS permissions. Test commands ran under the same OS identity as the service and could read files accessible to that identity.

**Change:** `runTrustedVerification()` now fails closed for Host execution with `UNSAFE_HOST_ISOLATION`. Docker execution also remains unavailable until a real Docker executor is integrated into this service. The service no longer claims to issue a trusted verdict from an unsafe Host process.

**Regression:** `trusted runner refuses host execution before untrusted code can access service files`. The test verifies that a marker command never executes.

**Important:** This is a deliberate availability reduction in exchange for safety. Trusted verification cannot succeed until an isolated executor is implemented.

### VK-004 — Partial required-check coverage could pass Merge Gate

**Severity:** Critical

**Evidence:** A two-check plan ran only the first required check. The first check passed, the second required check was skipped, and the verdict contained `status=pass` with `coverage.partial=true`. The original merge gate returned `allow=true`.

**Root cause:** The merge gate checked the verdict status but did not require complete required-check coverage.

**Change:**
- Merge Gate now requires full required-check coverage by default.
- Trusted mode always requires full coverage, even if a caller attempts to disable the general coverage option.
- Coverage structure is validated.
- Coverage metadata is included in the evidence manifest.
- The schema describes coverage fields.

**Regression:** `merge gate rejects a signed PASS with skipped required checks`.

### VK-005 — Non-loopback API binding without a strong bearer token

**Severity:** High

**Root cause:** The service previously allowed non-loopback binding without authentication when no token was configured.

**Change:** Non-loopback binding now requires a bearer token of at least 32 characters. Loopback-only development use remains possible without a token.

**Regression:** `trusted runner requires a strong token on non-loopback interfaces`.

## 4. Post-change verification

After the changes:

| Check | Result |
|---|---:|
| `npm test` | 208 total |
| Passed | 202 |
| Failed | 0 |
| Skipped | 6 |
| Red-team benchmark | 11/11 blocked |
| Fail-closed API smoke test | 24/24 rejected as expected |
| Unexpected API responses | 0 |
| Untrusted marker command executed | No |
| JavaScript syntax checks | 125 files, 0 errors |
| `npm pack --dry-run` | Successful |

The fail-closed smoke test used 24 requests at concurrency 4. It measured API rejection behavior only; it is not a performance benchmark of a functioning trusted execution backend.

### Skipped tests

Six tests were reported skipped. The test output explicitly identified these environment limitations:

- Docker image `ubuntu-base:local` unavailable.
- WSL distro `Ubuntu-22.04` unavailable.
- Session-view fixture unavailable (for example, a Stryker sandbox).
- WSL2 boundary unavailable on this host.

### Mutation testing

Mutation testing was not run. `npm ls --depth=0` reports the declared development dependencies `@stryker-mutator/core` and `@stryker-mutator/tap-runner` are not installed. No claim is made about the reported mutation score in the original README.

## 5. Current architecture status

Implemented in this working copy:

- Deterministic plan normalization and verdict aggregation.
- Environment allowlist for child processes.
- Stronger process-tree termination after timeout.
- Evidence manifest with coverage.
- Ed25519 signing and verification.
- Merge gate requiring signed trusted identity and complete required coverage.
- Local hash-chained audit store.
- Red-team regression tests.
- Fail-closed trusted-service API.

Not yet implemented:

- A real container/VM execution backend integrated with `trusted-service`.
- Separation of execution identity from signing identity.
- KMS/HSM signer or isolated signing service.
- Remote immutable audit storage and external hash anchoring.
- Production queue, concurrency control, rate limiting and durable job state.
- Real Docker/WSL boundary tests on supported hosts.
- Cross-platform Windows process-tree adversarial tests.

## 6. Release recommendation

**Status: hardened development snapshot; not production-ready as a trusted verification service.**

The most important change is that the service now refuses unsafe Host execution rather than issuing a signed result that can be forged or whose signing key can be read by the code being tested.

Do not re-enable Host execution for untrusted Pull Requests. The next engineering milestone must be a real isolated executor, with signing keys and trusted policy files kept outside the execution plane. Only after that integration is independently tested should the Trusted Runner be enabled as a production merge gate.

## 7. Files changed in this working copy

- `lib/exec.js`
- `lib/merge-gate.js`
- `lib/manifest.js`
- `lib/verdict-schema.js`
- `lib/schema/verdict.schema.json`
- `lib/trusted-service.js`
- `lib/redteam.js`
- `test/hardening.test.js`
- `test/trusted.test.js`
- `test/redteam.test.js`
- `scripts/soak.mjs`
- `README.md`
- `docs/trusted-verification-workflow.md`
- `docs/red-team.md`
- `docs/ARCHITECTURE.md`
- `docs/OPTIMIZATION-REPORT.md`
