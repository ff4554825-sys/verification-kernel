# Codex / generic agent

Codex has no universal hook contract, so use the runner as a required step in
your `AGENTS.md` / instructions and as a CI gate:

```sh
git add -A && git commit -m "..." || true
node /opt/verification-kernel/bin/agent-verify.js \
  --url http://127.0.0.1:8787 --project my-app --json
```

The agent may run local tests for feedback, but only the runner's verdict
counts. `VK_RUNNER_TOKEN` must be present in the agent's environment.
