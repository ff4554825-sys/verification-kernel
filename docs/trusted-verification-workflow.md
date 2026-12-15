# 可信验证工作流（Sprint 1 加固版）

这份文档描述当前仓库**已经实现**的安全边界，以及把一次验证从「Agent 自证」
变成「可复核证据」的操作顺序。未实现的部分在末尾单列，不混在一起说。

## 已实现的四道闸门

| 闸门 | 实现位置 | 作用 |
|---|---|---|
| 环境变量允许列表 | `lib/exec.js` `buildChildEnv` | 检查进程只拿到 PATH/HOME/区域设置/Windows 系统变量与 `VERIFICATION_*`，不再继承宿主凭据 |
| 进程组回收 | `lib/exec.js` `kill()` | 超时或中止时 POSIX 杀整个进程组（`detached` + `kill(-pid)`），Windows 用 `taskkill /T /F` |
| 提交绑定 | `lib/git-head.js`、`lib/kernel.js` verdict 的 `vcs` | verdict 记录 `{commit, dirty}`；CLI `--expect-commit <sha>` 不一致直接退出 2，不跑检查 |
| 容器加固 | `lib/test-patch-docker.js` `buildDockerArgs` | `--network none`、`--cap-drop ALL`、`--read-only`、`--user 10001:10001`、内存/CPU/PID 上限、`/tmp` noexec |

## 一次可信验证的操作顺序

1. **固定计划**：计划（`plan.json`）放在 Agent 不可写的 profile/CI 配置中，
   并在配置里写 `expectedPlanHash`。改动计划会让哈希变化并记录 `unknown`。
2. **固定安装**：验证器用打包副本安装到工作区之外（`npm pack` 后解包），
   不要用 `link:`/符号链接指向工作区源码。
3. **固定提交**：Agent 提交补丁后，先取 `COMMIT=$(git rev-parse HEAD)`。
4. **带提交校验运行**：
   ```bash
   node /opt/verification-kernel/bin/verify.js \
     --plan /etc/verification/plan.json --cwd "$REPO" \
     --expect-commit "$COMMIT" --sign-key /etc/verification/key.pem --json
   ```
5. **看 verdict**：`pass` / `fail` / `unknown` / `flaky` / `ask` 五态。
   `unknown`、`flaky` 都不算通过；`vcs.dirty = true` 说明验证对象不是干净提交。
6. **签名与归档**：`signVerdict` 对 verdict 主体（含 checks 里的 stdout/stderr
   证据）签名，不含 `artifacts`/`hashes` 与 `artifactPath` 这些事后字段；
   把 `latest.json` 复制到 Agent 不可写的审计目录。
7. **合并闸门**：CI 只在 `verdict.status === "pass"`、`verdict.vcs.commit`
   等于 PR head、`verdict-verify` 通过、且 `dirty === false` 时放行。

## 仍然需要独立服务才能做到的事（当前仓库未实现）

- 让签名私钥与最终裁决离开 Agent 可写的文件系统（KMS/独立服务/独立账号）。
- 隐藏验收测试的托管与下发（仓库里只有 `heldout` 目录约定和计划里的相对路径）。
- 远程不可变审计日志。
- 证据清单（manifest）单独签名：目前签名覆盖的是 verdict 主体，`artifacts`
  与 `hashes` 字段本身未签。

这些都属于 2.0 的 P1/P2，需要部署侧配合，不是改几行库代码能替代的。
