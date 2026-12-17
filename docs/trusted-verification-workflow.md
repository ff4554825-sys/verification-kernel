# 可信验证工作流（Docker 执行器接入后）

这份文档描述仓库当前的实际行为。**可信 Runner 现在只在 Docker 容器里执行注册的检查**；
Host 隔离仍然被拒绝。签名私钥仍是服务主机上的文件，审计链仍是本地文件——KMS 与远程不可变存储
尚未实现（见 `PHASE2-IMPLEMENTATION.md` 末尾）。

## 安全边界

| 闸门 | 实现位置 | 当前行为 |
|---|---|---|
| 环境变量允许列表 | `lib/exec.js` `buildChildEnv` | 检查进程只获得允许列表变量与 `VERIFICATION_*`（Host 模式的 `verify` 与容器内默认环境均不含宿主凭据） |
| 进程树清理 | `lib/exec.js` `kill()` | 超时/中止后，即使直接子进程先关闭，也对原进程组补发 SIGKILL |
| 提交绑定 | `lib/git-head.js`、verdict `vcs` | 记录 `{commit, dirty}`；`--expect-commit` 不符直接退出 2 |
| 完整覆盖 | `lib/merge-gate.js`、verdict `coverage` | merge gate 默认要求必需检查全部执行（`requireTrusted` 强制），coverage 进入 manifest 与 schema |
| 证据清单 | `lib/manifest.js` | 对每个 check 的 exit/signal/stdout/stderr/error 与 coverage 做哈希，`evidenceManifestHash` 在签名主体内 |
| 数字签名 | `lib/sign.js`、`lib/merge-gate.js` | Ed25519；`requireTrusted` 同时要求公钥并验签，`provenance.runner` 字符串本身不是身份 |
| Docker 执行器 | `lib/docker-executor.js` | 镜像必须 `@sha256:` 固定；非 root 数字 UID；`--network none`；只读根；cap-drop ALL / no-new-privileges；memory/cpus/pids/timeout/output 上限；`--pull=never`；每个 check 新建容器；超时按容器名 `docker rm -f` |
| 挂载边界 | `lib/trusted-service.js` | 只挂载 `/work`（临时 worktree，读写）与 `/assets`（校验后的隐藏测试，只读）；不挂签名密钥、配置、home、Docker socket |
| 可信 Runner | `lib/trusted-service.js`、`bin/trusted-runner.js` | 只接受 `{project, commit}`；计划、`expectedPlanHash`、资产哈希、executor 策略都在配置里；host 项目 `UNSAFE_HOST_ISOLATION`，无 Docker 守护进程 `ISOLATION_UNAVAILABLE`，执行器策略不合规 `INVALID_EXECUTOR` |
| 审计链 | `lib/audit-store.js` | 本地 JSONL 哈希链，进程内串行追加；不是远程不可变存储 |
| 红队基准 | `lib/redteam.js` | 11 项攻击回归（11/11 BLOCKED） |

## 一次可信验证的操作顺序

1. **准备镜像与环境**：确认 Docker 守护进程可达；把固定 digest 的执行器镜像拉到本地
   （`docker pull name@sha256:…`；服务以 `--pull=never` 运行，不自动拉取）。
2. **写 Runner 配置**（放 Agent 不可写目录）：项目注册包含 `repo`、`plan`、`expectedPlanHash`、
   `assets[{path,sha256,name}]`、`isolation: "docker"` 和 `executor{…}`；签名密钥、storeDir、
   auditFile 也在配置里。字段说明见 `PHASE2-IMPLEMENTATION.md`。
3. **启动 Runner**：`node bin/trusted-runner.js --config /etc/vk/runner.json --port 8787`。
   非 loopback 绑定要求 ≥32 字符 Bearer token；`GET /health` 开放，`POST /verify` 需鉴权。
4. **Agent 提交**：`git rev-parse HEAD` 得到 `COMMIT`，调用
   `node bin/agent-verify.js --url http://127.0.0.1:8787 --project my-app --json`
   （`VK_RUNNER_TOKEN` 从环境传入）。
5. **Runner 执行**：校验资产哈希 → 归一化计划并核对 `expectedPlanHash` → 校验隔离与 executor 策略 →
   Docker 可用性 → 临时 worktree 检出 `commit` 并核对 HEAD → 复制并复核 hidden assets →
   每个 check 启动一个容器（环境、挂载、资源上限如上）→ 生成 evidence manifest（含 coverage）→
   在主机上用文件密钥签名 → 写证据与审计链 → 清理 worktree 与暂存目录。
6. **合并闸门**：CI 校验 `status=pass`、完整覆盖、`vcs.commit=PR head`、`vcs.dirty=false`、
   manifest 重算一致、`provenance.runner=trusted-service`、公钥验签通过：
   ```sh
   node bin/merge-gate.js --verdict verified/latest.json \
     --commit "$PR_HEAD" --public-key verified/verification.pub \
     --require-signed --require-trusted --json
   ```
7. **回归**：`node bin/redteam.js` 应 11/11 BLOCKED；本地无 Docker 时
   `test/docker-executor.test.js` 的真实容器验收用例会 skipped，在有 Docker 的 Linux 主机
   （如 GitHub Actions ubuntu-latest）上会实际运行。

## 仍未完成

- **密钥托管**：签名私钥仍是 Runner 主机上的文件（不进容器，但服务进程可读），没有 KMS/HSM 或独立签名服务。
- **审计存储**：本地 JSONL 哈希链，单写进程内串行追加；无远程不可变存储和外部锚点。
- **授权与限流**：共享 Bearer token，无按调用方的项目级授权、速率限制、持久任务队列与重启恢复。
- **跨平台**：Windows/WSL2 上的真实容器验收未跑；本仓库的 Linux Docker 验收用例用 `alpine@sha256:…` 镜像。
- **容器≠VM**：宿主内核漏洞、Docker 守护进程被攻破仍属于主机级风险；更高保障需微虚拟机或专用临时 worker。
- **Mutation Testing 独立复测**：未安装 Stryker 依赖，未宣称重跑结果。
