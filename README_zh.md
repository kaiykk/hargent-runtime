# hargent-runtime

[English](README.md) | 中文

[![TypeScript 5.9](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square)](package.json)
[![Node.js >=22.19](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?style=flat-square)](package.json)
[![Tests: Vitest](https://img.shields.io/badge/Tests-Vitest-6E9F18?style=flat-square)](test/)
[![License: MIT](https://img.shields.io/badge/License-MIT-1F6F5B?style=flat-square)](LICENSE)
[![Companion Eval: agent-verdict](https://img.shields.io/badge/Companion%20Eval-agent--verdict-2B5B84?style=flat-square)](https://github.com/kaiykk/agent-verdict)

`hargent-runtime` 是一个用 TypeScript 写的 Coding Agent runtime，面向真实 Git 仓库上的多轮编码任务。它把改代码、跑验证和导出补丁拆成三道独立环节，全部由宿主侧控制，不把单次绿灯直接当成可交付结果。

本仓库只负责执行期，黑盒评测和基准测试放在配套仓库 [`kaiykk/agent-verdict`](https://github.com/kaiykk/agent-verdict)。

## 工作原理

![hargent-runtime architecture](docs/assets/architecture.svg)

无论运行 `--policy fixed`（确定性基线）还是 `--policy adaptive`（预算感知策略），每个回合都受同一套执行边界约束：

- 启动时把目标 Git 仓库复制到 `~/.hargent-cli/tasks/<taskId>/workspace/`，同时剥离 `.env*`、`*.pem`、`*.key` 和 `.ssh/*`，源仓库保持不动。
- 只读排查走 `:ro` 挂载，构建和测试放进 `--network=none --cap-drop=ALL` 的一次性 CoW sandbox。持久化改写统一由宿主侧的 `authorized_write`、`authorized_edit`、`authorized_delete` 落盘，写入前会检查符号链接并核对原文件 SHA-256。
- 写操作受单写者锁保护，落盘前先向 `fsync` 的 WAL 记下写意图和 SHA-256 前像。进程如果在写入中途崩溃，未闭合的写意图不会静默重放，而是挂起等待显式执行 `recover`。
- 验证记录绑定 `(targetId, specVersion, workspaceTreeSha)`，后续只要改过代码或新增需求，旧授权和旧通过记录就会失效。目标级发布门禁要求行为测试通过 `>0` 条用例，拒绝零测试退出，并拦截新增 `skip` 或净删断言。
- 每个回合结束时，决策引擎按剩余预算选择下一步（探索、修改、验证、修复或停止）；每次向上游发模型请求前，网关先在 WAL 预扣预算。

`checkpoint export` / `restore` 可导出并恢复工作区状态、有效授权与剩余预算，方便在相同起点上对照 `fixed` 和 `adaptive` 策略。`packages/dsh-plugin` 里的适配包验证了核心控制面也能脱离独立 CLI 接入外部宿主。WAL 事件格式、sandbox 隔离细则和 checkpoint 契约见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 快速开始

需要 Node.js `>=22.19` 和 `pnpm`。只有跑在线 `--network=none` 任务或 Docker 测试套件时才需要本地 Docker（macOS 可用 Colima）与预拉取镜像，下方离线测试不依赖 Docker。

```bash
pnpm install --frozen-lockfile && pnpm typecheck && pnpm build

# 零 Docker 离线测试（8 个测试文件）
pnpm exec vitest run \
  test/core-exploration-budget.test.ts \
  test/cli-exploration-governor.test.ts \
  test/cli-ownership-guard.test.ts \
  test/dsh-plugin-bundle.test.ts \
  test/gateway.test.ts \
  test/pr5a-git-tracked-ignored.test.ts \
  test/regressions/fault-fixture-replay.test.ts \
  test/v3-cycle2-control-plane.test.ts
```

上面两条命令会编译 CLI（`dist/packages/cli/src/bin.js`）与宿主适配包，然后运行 8 个离线测试文件，覆盖预算治理、归属校验、推理网关、控制面、忽略文件边界和故障样例回放。`test/` 下其余测试涉及容器隔离与 CoW 快照，需要本机启动 Docker。

### 运行一次受控任务

运行在线任务前，先在宿主环境变量中设置 `HARGENT_API_KEY`（或 `DEEPSEEK_API_KEY`）和本地已拉取镜像 `HARGENT_DOCKER_IMAGE`。runtime 不会自动读取 `.env`，密钥只留在宿主进程里，离线模式也不会自动拉取镜像。

```bash
export HARGENT_API_KEY="<your-key>"
export HARGENT_DOCKER_IMAGE="<local-image>"

./dist/packages/cli/src/bin.js start \
  --repo /path/to/repo \
  --from-head \
  --policy fixed \
  --task "Fix role-name validation while keeping existing API response fields compatible" \
  --verify "npm test"

./dist/packages/cli/src/bin.js status <taskId>
# Execution State:  completed
# Verification:     verified_current (verifiedByTests=true, appliesToCurrent=true)
# Review Readiness: ready_for_review

./dist/packages/cli/src/bin.js diff <taskId> --stat
./dist/packages/cli/src/bin.js export-patch <taskId> --out ./changes.patch
git -C /path/to/repo apply --check ./changes.patch
```

`start` 会在 `~/.hargent-cli/tasks/<taskId>/` 下创建隔离工作副本并写入 `action-log.jsonl`（可用 `--state-dir` 修改目录）。如果目标仓库有未提交改动，`start` 默认以退出码 `2` 拒绝启动，需要显式传 `--from-head`（只隔离已提交的 `HEAD`）或 `--snapshot-dirty`（带入非敏感的未提交文件）。

切换策略可改用 `--policy adaptive`，或直接调用 [`scripts/hargent-fixed.sh`](scripts/hargent-fixed.sh) 和 [`scripts/hargent-adaptive.sh`](scripts/hargent-adaptive.sh)。`export-patch` 在任务达到 `ready_for_review` 之前会以退出码 `2` 拒绝导出；传入 `--allow-unready` 可强制导出，产物交付状态会标为 `DRAFT_UNVERIFIED`。

完整命令（`continue`、`review`、`signoff`、`recover`、`checkpoint export/restore`、`export-fault-fixture`、交互式 `chat` 及退出码说明）见 [docs/CLI_USAGE.md](docs/CLI_USAGE.md)。

## 评测与沙箱开销

`hargent-runtime` 把执行和评测拆开。配套评测仓 [`agent-verdict`](https://github.com/kaiykk/agent-verdict) 只读取脱敏后的 WAL / 决策 JSONL 日志、checkpoint 和导出补丁，分别评估 `code pass`、`fresh verification evidence`、`policy compliance`、`full delivery` 以及单位可靠通过成本（`$/pass^k`）。

早期审计里常见两类问题：单元测试本身能过，却没有留下对应最终代码树的有效验证记录；或者本地命令跑出绿灯，独立验收时不通过。发布门禁用来拦住这类假绿灯，`fixed` 与 `adaptive` 的配对评测则用来检验预算感知策略的实际收益。实模型配对基准测试仍在进行，目前不宣称未经验证的通过率提升。runtime 写出 WAL 和决策 JSONL 前会剥离原始提示词、宿主路径和凭据，随后由 `agent-verdict` 投影为 OpenTelemetry spans。

一次性容器用 Copy-on-Write 快照加只读依赖投影压低验证开销，权威工作区逐字节不变。实测端到端一次性验证耗时在 macOS APFS 上从 7.4s 降到 1.4s（加速 `5.3–5.9×`），在 Linux ext4 上从 1.26s 降到 0.88s（加速 `1.43×`）。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| [`packages/core/src/`](packages/core/src/) | 与框架无关的 WAL 日志、写授权、发布门禁、预算感知决策策略、checkpoint、故障样例导出与敏感信息脱敏 |
| [`packages/cli/src/`](packages/cli/src/) | 独立 CLI 运行时：回合循环、受限环回推理网关、`--network=none` CoW Docker sandbox、宿主写通道与崩溃恢复 |
| [`packages/dsh-plugin/src/`](packages/dsh-plugin/src/) | 跨宿主适配包，验证核心控制面可脱离独立 CLI 接入外部宿主 |
| [`scripts/`](scripts/) | `fixed` / `adaptive` 策略封装脚本（`hargent-fixed.sh`、`hargent-adaptive.sh`）与适配包构建脚本 |
| [`test/`](test/) | 单元测试、控制面、推理网关、sandbox 隔离、WAL 崩溃恢复与故障样例回放套件 |
| [`docs/`](docs/) | 架构说明（[ARCHITECTURE.md](docs/ARCHITECTURE.md)）、CLI 参考（[CLI_USAGE.md](docs/CLI_USAGE.md)）与 SVG 架构图 |

## 路线图

- `v0.1`（已完成）：核心运行时治理。包含隔离工作副本、`--network=none` 一次性 CoW sandbox、带 WAL 崩溃恢复的受控宿主写通道、目标级发布门禁、故障样例导出和确定性 checkpoint。
- `v0.2`（进行中）：预算感知的测试时决策。在 WAL 预扣推理预算的约束下，通过 [`agent-verdict`](https://github.com/kaiykk/agent-verdict) 跑 `fixed` 与 `adaptive` 策略的实模型配对评测。
- `v0.3`（规划中）：评测门控扩展。计划覆盖回合级 Context Engineering、只在 `$/pass^k` 净正收益时启用的 Scoped Memory、受现有 sandbox 和写授权约束的 MCP 接入层，以及直接读脱敏 JSONL 的轻量 Trace/Cost Viewer。

## 许可证

MIT，详见 [LICENSE](LICENSE)。
