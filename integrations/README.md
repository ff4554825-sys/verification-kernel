# Agent / CI integrations

All integrations point at one deployment: the **trusted verification runner**
(`node bin/trusted-runner.js --config /etc/vk/runner.json`). The runner owns
the plans, the hidden-test asset hashes and the signing key; agents only learn
the project id and the commit SHA.

```
agent ──POST /verify {project, commit}──▶ trusted runner
                                            │ checkout commit in temp worktree
                                            │ run registered plan + asset hashes
                                            │ verdict + evidence manifest + signature
                                            ▼
                                      merge gate (CI)
```

Exit codes of `bin/agent-verify.js`: `0` = pass, `1` = not pass, `2` = runner
error/unreachable. The runner URL and token come from `--url` /
`VK_RUNNER_URL` and `--token` / `VK_RUNNER_TOKEN`.

- `claude-code/` — a `Stop` hook that blocks the turn until the trusted verdict passes.
- `codex/` — instructions + command to run before a branch is handed off.
- `cursor/` — rule + terminal command.
- `github-actions/` — workflow template that gates a PR on a signed trusted verdict.

These are templates: they assume a deployed runner and are not exercised by this
repository's test suite.
