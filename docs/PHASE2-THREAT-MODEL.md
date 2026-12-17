# Phase 2 Threat Model

## Assets

- Signing private key and signer access.
- Trusted project registry and policy.
- Hidden-test source files and expected hashes.
- Commit identity and execution provenance.
- Evidence manifests, audit records, and merge decisions.
- Host filesystem, credentials, and runtime availability.

## Adversaries

- A malicious or compromised Agent submitting a crafted commit.
- Malicious code executed by a registered verification check.
- A compromised dependency or package lifecycle script.
- A caller attempting project-ID enumeration, replay, resource exhaustion, or policy substitution.
- A local operator or CI job with accidental overbroad permissions.

## Trust boundaries

1. **Caller → API:** authentication and project authorization; caller input is untrusted.
2. **API → registry:** only server-controlled immutable registration is authoritative.
3. **Control plane → sandbox:** only a narrow job specification and source snapshot cross this boundary.
4. **Sandbox → control plane:** all logs and exit records are untrusted claims until checked against runtime state and policy.
5. **Control plane → signer:** signer accepts a narrow canonical payload only after policy validation.
6. **Verdict → merge gate:** signature and all semantic constraints are independently revalidated.

## Abuse cases and required controls

| Abuse case | Required control | Failure behavior |
|---|---|---|
| Read signing key from test process | Separate OS identity/VM or remote signer; no key mount | Refuse trusted execution |
| Replace hidden tests | Immutable registered asset hashes; no write mount | Refuse signing |
| Change plan after registration | Registry-owned normalized plan and pinned hash | Refuse signing |
| Execute a different commit | Detached checkout and in-sandbox SHA check | Refuse signing |
| Escape workspace with symlink/cwd | Canonical path checks and mount boundary | Reject check/job |
| Reach network or metadata services | Network namespace disabled and egress policy | Fail job; never PASS |
| Escape via Docker socket | Never mount runtime socket into sandbox | Refuse deployment configuration |
| Leave descendants running | Runtime-level container kill and wait | Keep job unresolved/unknown |
| Exhaust resources | CPU, memory, PID, disk, output and wall-time quotas | Unknown/fail; no trusted PASS |
| Replay old signed verdict | Bind commit, plan hash, policy version, nonce/job ID and expiry | Reject stale/replayed evidence |
| Forge provenance JSON | Pinned public key signature | Reject |
| Submit partial check selection | Require full required-check coverage | Reject merge |
| Poison logs with secrets/control chars | Output bounds and redaction; structured serialization | Preserve safe bounded evidence |
| Flood API | Auth, rate limits, per-project concurrency and queue quotas | 429/deny |

## Residual risks

A container is not a VM boundary against a hostile kernel exploit. Docker daemon compromise remains a host-level risk. For higher assurance, use disposable microVMs or dedicated ephemeral workers, a remote signer/KMS, immutable artifact storage, and independently managed CI merge policy. A signed verdict proves that a particular key signed a particular statement; it does not prove that the tests are complete or that the executor host was uncompromised.
