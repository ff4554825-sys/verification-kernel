# 可信验证工作流（2.0 增量）

这份文档描述仓库当前**已实现**的验证边界与操作顺序，末尾单列仍未实现的部分。

## 已实现的闸门

| 闸门 | 实现位置 | 作用 |
|---|---|---|
| 环境变量允许列表 | `lib/exec.js` `buildChildEnv` | 检查进程只拿到 PATH/HOME/区域设置/Windows 系统变量与 `VERIFICATION_*` |
| 进程组回收 | `lib/exec.js` `kill()` | 超时/中止杀整个进程组（POSIX `kill(-pid)`）或进程树（Windows `taskkill /T`） |
| 提交绑定 | `lib/git-head.js`、verdict `vcs` | 记录 `{commit, dirty}`；`--expect-commit` 不符直接退出 2 |
| 容器加固参数 | `lib/test-patch-docker.js` `buildDockerArgs` | 非 root、只读根、CPU/内存/PID 上限、noexec `/tmp`、网络关闭 |
| 证据清单 | `lib/manifest.js` | 对每个 check 的 exit/signal/stdout/stderr/error 做哈希，`evidenceManifestHash` 进入签名主体 |
| 运行来源 | `lib/provenance.js` | verdict 记录 `provenance.runner`（host / trusted-service / wsl）与环境 |
| 可信 Runner | `lib/trusted-service.js`、`bin/trusted-runner.js` | 只接受 `{project, commit}`；计划、`expectedPlanHash`、隐藏测试资产哈希、签名密钥都在 Runner 配置里；按 commit 建临时 worktree 运行 |
| 合并闸门 | `lib/merge-gate.js`、`bin/merge-gate.js` | 校验 pass、commit、clean、manifest、签名、`provenance=trusted-service`、计划哈希 |
| 审计链 | `lib/audit-store.js` | 追加式哈希链日志（本地文件，单写进程内串行） |
| 红队基准 | `lib/redteam.js`、`bin/redteam.js` | 10 项攻击自动复现，逐项 BLOCKED/SURVIVED |

## 一次可信验证的操作顺序

1. **部署 Runner**：`bin/trusted-runner.js --config /etc/vk/runner.json`，配置放在 Agent 不可写的目录。配置形如：

   ```json
   {
     "token": "[RUNNER_TOKEN]",
     "signing": { "privateKeyPath": "[KEY_PATH]" },
     "storeDir": "[VERDICT_STORE]",
     "auditFile": "[AUDIT_JSONL]",
     "projects": {
       "my-app": {
         "repo": "[REPO_PATH]",
         "plan": { "id": "my-app", "checks": [ { "id": "unit", "argv": ["node", "--test"], "required": true } ] },
         "expectedPlanHash": "[PLAN_SHA256]",
         "assets": [ { "path": "[HIDDEN_TEST_PATH]", "sha256": "[ASSET_SHA256]" } ],
         "isolation": "host"
       }
     }
   }
   ```

2. **Agent 提交**：`git rev-parse HEAD` 得到 `COMMIT`。
3. **提交验证**：`node bin/agent-verify.js --url http://127.0.0.1:8787 --project my-app --json`（`VK_RUNNER_TOKEN` 通过环境传入）。
4. **Runner 执行**：校验 token → 校验隐藏测试资产哈希 → 校验计划哈希 → 用 `git worktree add --detach` 检出 `COMMIT` → 在临时 worktree 运行计划（环境白名单、进程组回收）→ 生成 evidence manifest → 签名 → 写证据与审计链。
5. **合并闸门**：CI 只接受满足以下全部条件的 verdict：`status=pass`、`vcs.commit=PR head`、`vcs.dirty=false`、`evidenceManifestHash` 重算一致、`provenance.runner=trusted-service`、Ed25519 签名有效、可选的计划哈希一致：

   ```sh
   node bin/merge-gate.js --verdict verified/latest.json \
     --commit "$PR_HEAD" --public-key verified/verification.pub \
     --require-signed --require-trusted --json
   ```

6. **红队回归**：`node bin/redteam.js` 必须 10/10 BLOCKED；`node scripts/soak.mjs` 检查并发签名/审计链。

## 仍未实现 / 需要部署侧配合

- **隔离执行**：Runner 目前只支持 `isolation: "host"`；声明 `docker` 的项目会被拒绝（`ISOLATION_UNAVAILABLE`），不会静默降级。`runTestPatchDocker` 的容器加固参数在本机没有 Docker/WSL 实跑过。
- **密钥托管**：签名私钥是 Runner 主机上的文件路径，依赖 OS 权限；KMS/HSM 与远程不可变审计存储未接入。
- **审计存储**：本地 JSONL 哈希链，单写进程内用 Promise 链串行；多进程并发需外部文件锁；非远程不可变。
- **隐藏测试内容托管**：只登记路径与 SHA-256 并在每次运行前校验；文件本身的保密由 Runner 主机文件权限负责。
- **跨进程重试/死信**：Runner 没有持久任务队列；HTTP 请求失败即失败，审计链只记录成功产出的 verdict。
- **集成模板**：`integrations/` 下的 Claude Code / Codex / Cursor / GitHub Actions 配置未在本仓库测试套件中执行。
