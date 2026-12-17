# 可信验证工作流（安全状态说明）

这份文档区分当前实际实现与尚未实现的生产能力。当前版本已经修复了若干门禁与进程清理问题，但**可信 Runner 尚不能执行不可信代码**。

## 当前实现

| 闸门 | 实现位置 | 当前行为 |
|---|---|---|
| 环境变量允许列表 | `lib/exec.js` `buildChildEnv` | 检查进程只获得允许列表中的环境变量与 `VERIFICATION_*` |
| 进程树清理 | `lib/exec.js` `kill()` | 超时/中止时先发终止信号；直接子进程关闭后仍对原进程组发送强制终止，防止忽略 SIGTERM 的后代存活 |
| 提交绑定 | `lib/git-head.js`、verdict `vcs` | 记录 `{commit, dirty}`；`--expect-commit` 不符直接退出 |
| Docker 参数模板 | `lib/test-patch-docker.js` `buildDockerArgs` | 定义非 root、只读根、CPU/内存/PID 上限、noexec `/tmp`、关闭网络等参数；这不等于 Trusted Service 已集成 Docker 执行 |
| 证据清单 | `lib/manifest.js` | 对每个 check 的 exit/signal/stdout/stderr/error 做哈希 |
| 数字签名 | `lib/sign.js` | Ed25519 签名；签名证明数据完整性，不证明执行环境可信 |
| 运行来源 | `lib/provenance.js` | 记录 `provenance.runner` 和环境；来源字符串本身不是身份认证 |
| 合并闸门 | `lib/merge-gate.js` | 默认拒绝必需检查覆盖不完整的 PASS；`requireTrusted` 还强制要求公钥验证签名 |
| 审计链 | `lib/audit-store.js` | 本地 JSONL 哈希链；单进程串行，不是远程不可变存储 |
| 红队基准 | `lib/redteam.js` | 11 项攻击回归，包含进程树与签名来源伪造检查 |

## Trusted Runner 当前为何拒绝执行

`runTrustedVerification()` 会先校验项目注册、隐藏资产 SHA-256 和验证计划哈希，然后按隔离配置拒绝执行：

- `isolation: "host"` 或未设置隔离方式：返回 `UNSAFE_HOST_ISOLATION`。
- `isolation: "docker"`：返回 `ISOLATION_UNAVAILABLE`。即使 Docker 可用，当前 Trusted Service 也没有集成可用的容器执行后端。
- 其他隔离值：返回 `INVALID_ISOLATION`。

拒绝 Host 执行是有意的安全措施。Git Worktree 只隔离 Git 工作目录，不隔离操作系统权限。若测试代码与服务使用相同 OS 用户，它可以读取该用户可访问的文件，包括签名私钥。此前的受控测试已证明这一点。

## Merge Gate 的信任规则

当 CI 使用 `--require-trusted` 时，必须同时满足：

1. verdict schema 有效，状态为 `pass`；
2. Commit 与目标 Commit 完全一致；
3. 工作树为 clean；
4. Evidence Manifest 重算一致；
5. `provenance.runner` 为 `trusted-service`；
6. 配置了受信任公钥，且 Ed25519 签名有效；
7. 如配置了预期计划哈希，则计划哈希必须匹配。

不能仅凭 verdict 中自称的 `provenance.runner` 字段认定来源可信。

## 当前测试与限制

- `npm test`：本次修订后 206 项测试中 200 项通过、0 项失败、6 项因 Docker/WSL 环境不可用而跳过。
- 红队基准：11/11 攻击场景被阻断；这是仓库内的定向测试，不等同于完整渗透测试。
- Docker/WSL：本次环境没有可用的对应隔离运行环境，因此未验证真实容器边界。
- 可信执行：当前故意 fail closed；在接入独立容器/VM 执行器之前，不应将 Trusted Runner 用于生产合并门禁。

## 下一阶段必须完成

1. 将不可信测试代码放入独立容器或 VM，使用独立 UID、只读控制面、受限网络和资源配额。
2. 签名私钥只留在可信控制面；执行面不能挂载或读取密钥。
3. 执行面仅返回结构化结果和证据，控制面重新核验 Commit、计划哈希、测试资产哈希与执行器身份后签名。
4. 对容器镜像按 digest 固定，验证镜像来源，并测试逃逸、挂载、网络和资源耗尽场景。
5. 将审计链锚定到远程不可变存储，并实现多实例并发协调。
6. 在真实 Linux/Docker 与 Windows/WSL 主机上执行完整安全测试。
