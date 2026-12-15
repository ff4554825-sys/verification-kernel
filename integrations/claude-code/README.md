# Claude Code (Stop hook)

Add to the project's `.claude/settings.json` (or `~/.claude/settings.json`):

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /opt/verification-kernel/bin/agent-verify.js --url http://127.0.0.1:8787 --project my-app >/dev/null 2>&1 || { node /opt/verification-kernel/bin/agent-verify.js --url http://127.0.0.1:8787 --project my-app >&2; exit 2; }"
          }
        ]
      }
    ]
  }
}
```

`exit 2` tells Claude Code to keep going and feeds stderr back as the reason.
The runner verifies the **committed** HEAD; uncommitted changes are warned
about by `agent-verify.js` and are not part of the verdict. Export
`VK_RUNNER_TOKEN` in the environment that launches Claude Code.
