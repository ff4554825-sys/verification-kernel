# Verification Kernel — Architecture and Security Design

## 1. Purpose

Verification Kernel is an evidence-producing verification layer for AI coding agents. It should answer a narrow engineering question:

> For a specific source commit and a specific trusted verification policy, did every required check execute in an acceptable environment and produce evidence that can be independently verified?

It is not a theorem prover, a proof of program correctness, or a guarantee that tests are complete. A `PASS` means only that the registered required checks passed under the recorded policy and execution environment.

## 2. Current implementation map

| Component | Source | Responsibility | Current status |
|---|---|---|---|
| Plan normalization | `lib/kernel.js` | Validate plans, normalize checks, execute checks, aggregate verdicts | Implemented |
| Process executor | `lib/exec.js` | Spawn argv commands, limit inherited environment, capture output, enforce timeouts | Implemented; process-tree cleanup hardened |
| DSH integration | `lib/dsh.js`, `index.js`, `cordis.patch.yml` | Integrate verification with Agent/Host lifecycle | Implemented; host plugin remains part of the agent-controlled environment unless deployed outside its write scope |
| Evidence manifest | `lib/manifest.js` | Hash check evidence and coverage metadata | Implemented |
| Signature | `lib/sign.js` | Ed25519 signing and verification | Implemented; private-key custody remains deployment-sensitive |
| Merge gate | `lib/merge-gate.js` | Enforce status, commit, clean tree, coverage, manifest, provenance and signature | Implemented; trusted mode now requires a public key |
| Trusted service API | `lib/trusted-service.js` | Validate registered projects, plans and hidden assets; expose `/verify` | Deliberately fail-closed until a sandbox executor is integrated |
| Docker patch helper | `lib/test-patch-docker.js` | Copy and test a patch in a WSL/Docker helper flow | Separate helper; not wired into the trusted-service execution path |
| Audit log | `lib/audit-store.js` | Local JSONL hash chain | Implemented; not remotely immutable and multi-process writes need external coordination |
| Red-team suite | `lib/redteam.js` | Reproduce selected verifier attacks | 11 targeted scenarios |

## 3. Target production architecture

The production design separates the trusted control plane from the untrusted execution plane. The most important invariant is that code under test must never run with access to the signing key, trusted policy files, hidden-test originals, or control-plane credentials.

```mermaid
flowchart TB
    A[Agent / CI / Developer] --> B[API Gateway]
    B --> C[Authentication and Request Validation]
    C --> D[Project Registry and Policy Resolver]
    D --> E[Commit and Plan Pinning]
    E --> F[Ephemeral Sandbox Scheduler]
    subgraph TRUSTED["Trusted Control Plane"]
      B
      C
      D
      E
      H[Evidence Validator]
      I[Signing Service / KMS]
      J[Audit and Artifact Store]
      K[Merge Gate]
    end
    subgraph UNTRUSTED["Untrusted Execution Plane"]
      F --> G[Ephemeral Container or VM]
      G --> L[Agent Commit and Test Commands]
      L --> M[Structured Results and Logs]
    end
    M --> H
    H --> I
    I --> J
    J --> K
    K --> N[Allow / Deny / Manual Review]
```

### 3.1 Trusted control plane

Responsibilities:

- Authenticate callers and authorize project identifiers.
- Resolve an immutable project registration.
- Pin the exact commit SHA, plan hash, hidden-test asset hashes and executor image digest.
- Create a one-job sandbox with narrowly scoped mounts and resource limits.
- Validate the returned execution record.
- Recompute the evidence manifest.
- Sign only after all policy checks pass.
- Persist the verdict and audit event outside the agent workspace.

The control plane must not mount its private signing key into the sandbox. Prefer a KMS/HSM-backed signing operation or a separate signer process with a narrow request schema.

### 3.2 Untrusted execution plane

Each verification attempt should receive a fresh container or VM:

- Non-root UID/GID.
- Read-only base filesystem.
- Only the source snapshot and required test inputs mounted.
- No signing key, cloud credentials, SSH agent, Docker socket, host home directory or control-plane config.
- Network disabled by default; explicit allowlisted egress only when a test genuinely requires it.
- CPU, memory, PID, disk, wall-clock and output-size quotas.
- Seccomp/AppArmor or an equivalent host policy.
- Immutable executor image pinned by digest.
- Destroy the environment after collecting results.

A Git Worktree is useful for source isolation and cleanup, but it is not an operating-system security boundary.

### 3.3 Evidence and signing plane

The execution plane returns data, not authority. The control plane validates:

- Requested commit equals checked-out commit.
- Plan hash equals the registered plan hash.
- Hidden assets match registered hashes.
- Every required check ran exactly as specified.
- No required check was skipped.
- Exit status, timeout, cancellation and retry semantics are internally consistent.
- Executor identity and image digest match policy.
- Evidence manifest recomputes correctly.

Only then does the signer sign a canonical verdict. The signature should cover the commit, plan hash, required-check coverage, check evidence, executor identity, policy version, and manifest hash.

### 3.4 Merge gate

The merge gate should default to deny. It should require:

1. Valid verdict schema.
2. `status === "pass"`.
3. Exact target commit match.
4. Clean source state.
5. Complete required-check coverage.
6. Matching plan hash.
7. Valid evidence manifest.
8. Trusted executor provenance.
9. Valid Ed25519 signature from a pinned public key.
10. An acceptable policy and executor version.

`provenance.runner` is descriptive metadata. It is not proof of identity unless covered by a valid signature from a trusted key.

## 4. Request-to-verdict sequence

1. Caller submits `{ project, commit }`; caller cannot supply a plan or hidden-test path.
2. API authenticates the caller and applies project-level authorization and rate limits.
3. Registry resolves the immutable plan, expected plan hash, asset hashes and sandbox policy.
4. Control plane fetches/checks out the exact commit and verifies the checked-out SHA.
5. Scheduler starts a disposable sandbox with no access to control-plane secrets.
6. Sandbox runs the registered checks with explicit timeouts and resource quotas.
7. Sandbox returns structured exit evidence and bounded logs.
8. Control plane validates the execution receipt and recomputes the manifest.
9. Signer signs the canonical verdict.
10. Audit store persists the signed verdict and a chained event.
11. CI independently verifies signature, commit, plan hash, coverage and policy before allowing merge.

## 5. Verdict semantics

| Status | Meaning | Merge behavior |
|---|---|---|
| `pass` | Every required check that is in scope passed | Allow only if all other gate conditions pass |
| `fail` | At least one required check failed | Deny |
| `unknown` | A required check could not be verified, timed out, was cancelled or did not run | Deny |
| `flaky` | A required check failed before a later retry passed | Deny by default; require explicit policy |
| `ask` | A required check needs a human decision | Deny pending review |

Optional checks may fail without changing the required-check verdict, but their results remain visible. Skipping an optional check is different from skipping a required check. A partial run may be useful for local feedback, but it must not receive full merge permission.

## 6. Security invariants

- **I1 — Policy immutability:** Agent-controlled files cannot change the registered plan or hidden-test hashes used by the trusted service.
- **I2 — Commit binding:** A verdict is valid only for the exact commit it names.
- **I3 — No secret in execution plane:** Test code cannot read signing keys or control-plane credentials.
- **I4 — No silent downgrade:** If requested isolation is unavailable, verification fails closed.
- **I5 — Complete required coverage:** A partial run cannot be promoted to a full merge PASS.
- **I6 — Signed provenance:** Trusted identity is accepted only when a pinned public key verifies the signature.
- **I7 — Evidence integrity:** Any change to check output, status, coverage or manifest invalidates the verdict.
- **I8 — Bounded execution:** Timeouts terminate the entire process tree; resource use is bounded by the sandbox.
- **I9 — Auditable decisions:** Every allow/deny decision records the policy version and evidence references.
- **I10 — No self-certification:** The agent cannot modify the verifier, policy, hidden tests, signer or merge gate used to judge its own patch.

## 7. Key design decisions and rationale

| Decision | Why | Rejected alternative |
|---|---|---|
| Separate control and execution planes | Prevent test code from reading the signing key or changing trusted policy | Running tests in a Git Worktree under the service account |
| Fail closed when sandbox is unavailable | A weaker fallback silently changes the security claim | Automatically falling back from Docker to Host |
| Require a public key when `requireTrusted` is set | A JSON provenance string can be forged | Trusting `runner === "trusted-service"` |
| Require full required-check coverage | A selected subset can pass while an unrun required test would fail | Treating any partial PASS as merge-ready |
| Seal coverage into the evidence manifest | Coverage is part of what the verdict claims to have tested | Hashing only executed check logs |
| Kill the process group after direct-child close | A descendant can ignore SIGTERM while its parent exits | Clearing escalation timers when only the direct child closes |
| Keep audit storage outside the workspace | Agent edits to workspace files must not rewrite audit evidence | Writing authoritative audit data into the project directory |
| Pin executor image by digest | Tags can move between runs | Trusting mutable image tags |

## 8. Delivery phases

### Phase 1 — Core hardening

- Process-tree termination regression tests.
- Cryptographic identity enforcement in the merge gate.
- Full required-check coverage enforcement.
- Evidence manifest coverage binding.
- Fail-closed trusted-service behavior until sandbox execution exists.

### Phase 2 — Trusted sandbox

- Integrate Docker or a VM executor into `trusted-service`.
- Use a dedicated unprivileged identity and minimal mounts.
- Keep signing key outside the execution environment.
- Pin images and add container escape, mount and network tests.
- Test on supported Linux and Windows/WSL hosts.

### Phase 3 — Operational trust

- KMS/HSM or isolated signer.
- Remote append-only audit storage and external hash anchoring.
- Request authorization, rate limits, concurrency quotas and durable job state.
- Key rotation, revocation and policy-version migration.
- Reproducible benchmark and soak reports.

### Phase 4 — Ecosystem

- Stable API and SDK contracts.
- Agent integrations and CI templates.
- Compatibility tests across Node versions and operating systems.
- Public benchmark methodology and independently reproducible results.
