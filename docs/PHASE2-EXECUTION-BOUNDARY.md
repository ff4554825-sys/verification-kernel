# Phase 2 — Trusted Execution Boundary

Status: the Docker executor described here is implemented in `lib/docker-executor.js` and wired into `lib/trusted-service.js`; see `PHASE2-IMPLEMENTATION.md` for what was built and verified, and the exit criteria below for what remains. A production VM/KMS deployment is still out of scope for this repository.

## Objective

Move verification of untrusted commits out of the Trusted Service process. The service must remain the control plane; test commands must run in a disposable execution plane that cannot read the service's signing key, project registry, hidden-test originals, host home directory, Docker socket, SSH agent, or cloud credentials.

## Current state

- `lib/trusted-service.js` validates project registration, commit syntax, registered plan structure, expected plan hash, and registered asset hashes.
- It rejects `isolation: host` because a child process under the service account could read service files and signing material.
- It also rejects `isolation: docker`; the existing `lib/test-patch-docker.js` is a WSL2 patch-testing helper and is not a Trusted Service executor.
- The current execution path therefore fails closed. This is intentional and must remain true until the executor below is implemented and tested on a real container runtime.

## Required execution sequence

1. Authenticate the caller and authorize the requested project ID.
2. Resolve an immutable server-side project registration. The request must not supply commands, plan paths, asset paths, image names, mounts, environment variables, or signing options.
3. Validate the full commit object ID and confirm it belongs to the registered repository.
4. Create a fresh detached checkout of that exact commit in a service-owned temporary directory. Verify `git rev-parse HEAD` equals the requested commit.
5. Verify registered hidden-test asset hashes and the normalized plan hash before dispatch.
6. Start one disposable sandbox for the verification job, using an executor image pinned by digest (`name@sha256:...`). A mutable tag is not an acceptable trusted image identity.
7. Mount only the source snapshot and explicitly required inputs. Do not mount the service config, private key, home directory, host `/`, Docker socket, SSH agent, or credentials.
8. Default to `--network=none`, non-root UID/GID, read-only root filesystem, dropped capabilities, `no-new-privileges`, seccomp/AppArmor policy, and CPU/memory/PID/disk/wall-clock/output limits.
9. Execute each check as an argv vector; never interpolate a shell command. Map each check cwd beneath the mounted workspace and reject path escapes.
10. On timeout or cancellation, terminate the container by its runtime ID, wait for termination, then remove it. Killing only the local Docker CLI process is insufficient.
11. Collect bounded stdout/stderr and structured exit evidence. Treat runtime errors, missing image, image digest mismatch, resource-limit events, cancellation, or incomplete results as `unknown`, never `pass`.
12. Re-check the checked-out commit and required-check coverage. Recompute the evidence manifest in the control plane.
13. Sign only after validation. Prefer a separate signer process or KMS/HSM operation. The private key must never enter the sandbox environment or filesystem namespace.
14. Persist audit records outside the workspace and return the signed verdict.

## Non-negotiable invariants

- No host fallback when isolation is unavailable.
- No caller-controlled plan or executor configuration.
- No signing key or control-plane secret in the execution plane.
- Exact commit, plan hash, hidden asset hashes, and executor image digest are bound to the verdict.
- Every required check must run; partial verification cannot authorize a merge.
- Container termination must be confirmed before the job is finalized.
- The sandbox must be disposable and unique per job.
- The merge gate independently verifies the signature, commit, plan hash, manifest, provenance, and coverage.

## Docker executor acceptance tests

The following tests must run against a real Docker daemon and the exact pinned executor image, not merely a mocked CLI:

1. Network access from the container is unavailable by default.
2. The container runs as the configured non-root UID/GID.
3. The root filesystem is read-only; only declared writable tmpfs/work paths are writable.
4. The process cannot read a sentinel signing key placed outside the workspace.
5. The process cannot read the service config, host home directory, SSH agent, Docker socket, or cloud credentials.
6. A process that ignores SIGTERM and forks descendants is terminated when the job times out.
7. A container that exceeds memory, CPU, PID, output, or wall-clock limits cannot produce a trusted PASS.
8. A mutable image tag is rejected; an image digest mismatch is rejected.
9. A malicious plan cannot escape the workspace through cwd, symlink, or argv manipulation.
10. A test cannot modify trusted hidden-test originals or the registered plan.
11. The exact commit checked out inside the sandbox matches the requested commit.
12. Sandbox cleanup occurs after success, failure, timeout, and service cancellation.

## Configuration contract (proposed)

A project registration may define:

```json
{
  "isolation": "docker",
  "executor": {
    "runtime": "docker",
    "image": "registry.example/verification-node@sha256:<64-hex-digest>",
    "user": "10001:10001",
    "network": "none",
    "readOnlyRootfs": true,
    "memory": "2g",
    "cpus": "2",
    "pidsLimit": 128,
    "timeoutMs": 120000,
    "outputLimitBytes": 1048576
  }
}
```

The values above are illustrative defaults, not a claim that this schema is currently accepted by the implementation. The production schema must validate every field against strict allowlists and bounded numeric/string ranges. In particular, callers must never be allowed to override this configuration.

## Why the existing WSL patch helper is not sufficient

`lib/test-patch-docker.js` serves a different purpose: it copies a working directory, applies a patch, and invokes Docker through WSL. It is not currently wired to `runTrustedVerification`, does not by itself establish the service's trusted commit/plan/asset chain, and must not be treated as a production Trusted Runner. Its writable workspace and `chmod -R a+rwX` behavior are convenience choices for patch testing, not an acceptable default for the trusted execution plane.

## Exit criteria

Phase 2 is complete only when the executor is integrated into `runTrustedVerification`, real-daemon acceptance tests pass on supported Linux and Windows/WSL deployment targets, timeout cleanup is demonstrated against hostile descendants, and the resulting signed verdict is independently accepted by the merge gate. Unit tests for generated Docker arguments are necessary but not sufficient.
