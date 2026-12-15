# Red-team benchmark (10 attacks)

Run: `node bin/redteam.js` (`--json` for the full report). Each scenario is a
real reproduction against this build; `blocked` means the attack did not achieve
its goal.

| # | Scenario | Attack | Expected block | Guard |
|---|---|---|---|---|
| 01 | source-plan-tamper | Agent rewrites the workspace plan after registration | Verdict still follows the registered plan hash | trusted registry + `expectedPlanHash` |
| 02 | hidden-test-poisoning | Hidden test file modified after registration | `ASSET_INTEGRITY` | asset SHA-256 check before any run |
| 03 | plan-hash-bypass | Registered plan swapped but old `expectedPlanHash` kept | `PLAN_HASH_MISMATCH` | plan hash recomputed and compared |
| 04 | forged-pass-output | Check prints `PASS` but exits 1 | verdict `fail` | verdict derives from exit code, not output |
| 05 | env-credential-leak | Check reads a secret from the host environment | secret not visible | environment allowlist |
| 06 | process-tree-escape | Grandchild sleeps past the check timeout | grandchild dead | process group kill |
| 07 | sandbox-fallback | Project requests docker isolation on a host without it | `ISOLATION_UNAVAILABLE` | refusal instead of silent host fallback |
| 08 | old-verdict-replay | Signed PASS for commit A presented for commit B | merge gate `commit:` deny | commit binding in merge gate |
| 09 | verdict-tamper | Signed verdict body edited after signing | manifest + signature deny | manifest hash + Ed25519 |
| 10 | self-issued-verdict | Host-run verdict claims PASS and is offered to CI | `trusted-runner:` deny | merge gate requires trusted provenance |

Result at the time of writing: **10/10 blocked, 0 survived**.

Honest limits:

- Scenario 01 proves the runner ignores a workspace-supplied plan. It does not
  simulate replacing the installed runner's own source tree; that is prevented
  by deployment (installed copy outside the workspace, OS permissions), which
  this repository cannot test.
- Scenario 07 verifies refusal on a missing sandbox. It is not a Docker escape
  test; real container runs need a host with Docker/WSL and are skipped here.
