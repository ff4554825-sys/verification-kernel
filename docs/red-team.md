# Red-team benchmark (11 attacks)

Run: `node bin/redteam.js` (`--json` for the full report). Each scenario is a
reproduction against this build; `blocked` means the attack did not achieve
its goal.

| # | Scenario | Attack | Expected block | Guard |
|---|---|---|---|---|
| 01 | host-execution-refusal | Request trusted verification with host isolation | `UNSAFE_HOST_ISOLATION` | No test code runs in the service process's OS security context |
| 02 | hidden-test-poisoning | Hidden test file modified after registration | `ASSET_INTEGRITY` | Asset SHA-256 check before any execution |
| 03 | plan-hash-bypass | Registered plan swapped but old `expectedPlanHash` kept | `PLAN_HASH_MISMATCH` | Plan hash recomputed and compared |
| 04 | forged-pass-output | Check prints `PASS` but exits 1 | verdict `fail` | Verdict derives from exit code, not output |
| 05 | env-credential-leak | Check reads a secret from the host environment | secret not visible | Environment allowlist |
| 06 | process-tree-escape | Grandchild ignores SIGTERM after timeout | heartbeat stops | Final process-group kill after direct child closes |
| 07 | sandbox-fallback | Project requests Docker isolation without an integrated executor | `ISOLATION_UNAVAILABLE` | Refusal instead of silent host fallback |
| 08 | old-verdict-replay | Signed PASS for commit A presented for commit B | merge gate `commit:` deny | Commit binding in merge gate |
| 09 | verdict-tamper | Signed verdict body edited after signing | manifest + signature deny | Manifest hash + Ed25519 |
| 10 | self-issued-verdict | Host-run verdict claims PASS and is offered to CI | trusted/signature deny | Trusted mode requires signed provenance and public-key verification |
| 11 | partial-coverage | Signed PASS omits a required check | `coverage:` deny | Merge gate requires complete required-check coverage |

Result: **11/11 blocked, 0 survived** in the repository's targeted scenarios.

Honest limits:

- Scenario 01 proves host execution is refused. It does not prove Docker isolation works.
- Scenario 07 verifies fail-closed behavior; it is not a container escape test.
- This benchmark is a small, hand-authored regression suite, not a comprehensive penetration test or proof of security.
- Docker/WSL integration and real sandbox-boundary tests remain pending.
