# Phase 2 — Trusted Docker Executor (implementation report)

Status: **Docker execution path implemented and wired into `trusted-service`; host
execution remains refused.** Real-daemon acceptance tests are included and run
wherever a Docker daemon is available (they skip on hosts without one). Signing
key custody is still a local file; KMS/remote immutable audit are not done. This
is not a production trust service yet.

## What was built

- `lib/docker-executor.js`
  - `validateExecutorConfig`: deny-by-default schema for the executor block.
    Image must be pinned by digest (`name@sha256:<64 hex>`), user must be a
    non-root numeric uid/gid, network must be `none`, rootfs must be
    read-only, memory/cpus/pids/timeout/output limits must be bounded.
  - `buildDockerRunArgs`: `docker run --rm --name vk-… --pull=never --network none
    --read-only --user UID:GID --cap-drop ALL --security-opt no-new-privileges
    --memory … --cpus … --pids-limit … --tmpfs /tmp:rw,noexec,nosuid,size=64m
    -v <worktree>:/work:rw [-v <assets>:/assets:ro] --workdir /work [-env] IMAGE argv…`.
    The check argv is appended after the image, never passed through a shell.
  - `runDockerCheck`: one fresh container per check, bounded stdout/stderr,
    wall-clock timeout, container removal by name (`docker rm -f`) on timeout or
    output overflow. Docker runtime exit codes 125/126/127 become `unknown`.
  - `stageAssets`: copies hidden-test assets into a private directory and
    re-hashes the copies so a file changed after registration cannot reach the
    sandbox.
- `lib/trusted-service.js`
  - Validates project, commit, registered asset hashes, normalized plan and
    `expectedPlanHash`, then executor policy.
  - Refuses host projects (`UNSAFE_HOST_ISOLATION`), unknown isolations and
    missing Docker daemons (`ISOLATION_UNAVAILABLE`), and invalid executor
    configs (`INVALID_EXECUTOR`).
  - Checks out the exact commit in a temporary detached Git worktree and
    verifies `git rev-parse HEAD`.
  - Runs the registered plan with a per-check executor that maps the check's
    worktree cwd to `/work/...`; check timeouts are capped by the executor
    timeout.
  - Attaches provenance (`runner: trusted-service`, `isolation: docker`,
    `executor.image`), seals the evidence manifest, signs on the host with the
    configured Ed25519 key, writes artifacts and an audit-chain event, cleans up
    the worktree and staging directory.
- Tests: `test/docker-executor.test.js`
  - Unit: executor config rejection/acceptance; `docker run` argv (flags, mounts,
    image position, no docker socket, no secret paths).
  - Seam: full signed-verdict orchestration through an injected check executor
    (works without Docker); failing check → `fail`; host refusal, missing daemon
    and unpinned image rejection.
  - Real daemon (auto-skip without Docker): non-root uid, read-only rootfs,
    `/work` writable on host side absent, verified asset readable and immutable,
    host sentinel path invisible, no network, verdict pass + signature +
    manifest + merge gate; timeout removes the container.

## Project registration example

```json
{
  "baseDir": "[CONFIG_DIR]",
  "token": "[RUNNER_TOKEN_32_CHARS]",
  "signing": { "privateKeyPath": "[KEY_PATH_OUTSIDE_SANDBOX]" },
  "storeDir": "[VERDICT_STORE]",
  "auditFile": "[AUDIT_JSONL]",
  "projects": {
    "my-app": {
      "repo": "[REPO_PATH]",
      "plan": { "id": "my-app", "checks": [
        { "id": "unit", "argv": ["node", "--test"], "required": true, "timeoutMs": 120000 },
        { "id": "hidden", "argv": ["node", "/assets/hidden.mjs"], "required": true, "timeoutMs": 30000 }
      ] },
      "expectedPlanHash": "[PLAN_SHA256]",
      "assets": [{ "path": "[HIDDEN_TEST_PATH]", "sha256": "[ASSET_SHA256]", "name": "hidden.mjs" }],
      "isolation": "docker",
      "executor": {
        "runtime": "docker",
        "image": "alpine@sha256:[64_HEX]",
        "user": "10001:10001",
        "network": "none",
        "readOnlyRootfs": true,
        "memory": "256m",
        "cpus": 1,
        "pidsLimit": 64,
        "timeoutMs": 30000,
        "outputLimitBytes": 65536
      }
    }
  }
}
```

The image must already exist locally (`--pull=never`); the image needs whatever
runtime the registered checks use (for Node checks, a digest-pinned Node image).
Hidden-test assets appear inside the container at `/assets/<name>` read-only.

## Error codes returned by `POST /verify`

| Code | HTTP | Meaning |
|---|---|---|
| `UNKNOWN_PROJECT` | 404 | project id not registered |
| `INVALID_COMMIT` | 400 | commit is not a full hex SHA |
| `PLAN_HASH_MISMATCH` | 409 | registered plan ≠ `expectedPlanHash` |
| `ASSET_INTEGRITY` | 409 | registered hidden asset missing or changed |
| `UNSAFE_HOST_ISOLATION` | 503 | project asks for host isolation |
| `ISOLATION_UNAVAILABLE` | 503 | Docker daemon unreachable |
| `INVALID_EXECUTOR` | 500 | image not digest-pinned, root user, open network, missing limits, … |
| `CHECKOUT_FAILED` / `COMMIT_MISMATCH` | 404 / 409 | commit cannot be checked out or does not match |

## Still not done (matches the audit's open items)

- KMS/HSM or a separate signer process; the key is still read from a host file
  by the service process (it is not mounted into containers).
- Real Windows/WSL2 validation; acceptance tests above ran on Linux hosts with
  Docker (GitHub Actions `ubuntu-latest`).
- Remote immutable audit storage and external hash anchoring.
- Independent re-run of mutation testing (Stryker dev dependencies not installed).
- Per-caller authorization beyond the shared bearer token, rate limits, durable
  job queue/state, and image-refresh/pull policy.
- A container is not a VM boundary: a hostile kernel exploit or Docker daemon
  compromise stays host-level risk (see `PHASE2-THREAT-MODEL.md`).
