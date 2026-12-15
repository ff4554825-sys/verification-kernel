# Cursor

Terminal flow (also usable as a task/rule):

```sh
node /opt/verification-kernel/bin/agent-verify.js \
  --url http://127.0.0.1:8787 --project my-app
```

In `.cursor/rules/verification.mdc` add: "Before claiming a task is complete,
run `agent-verify.js` against project `my-app`; if it exits non-zero, report
the verdict instead of saying completed."
