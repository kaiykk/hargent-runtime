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

### 动态策略

新建任务时，同时设置 `HARGENT_CP_DYNAMIC_DECISION=1` 和 `--policy adaptive` 才会启用 v2 决策。可从决策记录的 `weightsVersion` 核对。

- 读到新代码、实际修改或验证结果变化算强进展。仅拿到不同的命令输出算弱进展。探索停滞时，宿主会限制下一轮的 `bash`（`ADMISSION_NARROWED`），仍允许定向读取和已获授权的修改。
- `ToolOutputGate` 在截断前把原始输出交给宿主判定。模型每批最多收到 `24,576 B`。重复内容用 `DUPLICATE_OF` 标记，长输出可凭 `SP_REF` 调用 `read_spool_slice` 分段读取。
- 必验全过后，宿主可从 Python、TypeScript 和 Go 公开测试中挑选与必验不同的命令做补验（`HOST_SUPPLEMENTARY_VERIFY`）。补验可以否决交付，不能替代必验。
- 过测后若写入被拒，宿主会核对日志里没有对应的写入意图，且代码树未变。满足条件后可给模型一次只写交付说明的机会（`FINALIZE_ONLY`，`tool_choice="none"`）。这次机会和请求预留在同一条日志里扣减。
- 网关按 `1e-8` 美元为单位预检请求费用上限。余额不足时在发送前暂停，遇到确定的预算拒绝（HTTP `429`）不重试。

## 快速开始

需要 Node.js `>=22.19` 和 `pnpm`。只有跑在线 `--network=none` 任务或 Docker 测试套件时才需要本地 Docker（macOS 可用 Colima）与预拉取镜像，下方离线测试不依赖 Docker。

```bash
pnpm install --frozen-lockfile && pnpm typecheck && pnpm build

sh scripts/test-offline.sh
```

构建会生成 `dist/packages/cli/src/bin.js` 和 DSH 插件包。[离线脚本](scripts/test-offline.sh) 将 `AEH_ROOT` 设为 `/nonexistent`，只运行完全独立的测试文件。直接运行 `pnpm test` 还会执行依赖真实 Docker 的测试。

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

## 配对评测

55 局历史运行中，603 笔已结请求的缓存输入占 token 的 `89.69%`，占费用的 `7.54%`。输出只占 token 的 `3.89%`，却占费用的 `65.47%`。另两笔待核请求未计入比例。

另有 30 局探索性配对运行，覆盖 Python、TypeScript 和 Go。最后一批 6 对任务中，4 局无效，只有 3 对两边都有效。动态组与固定组分别交付 `2/3` 和 `0/3`，共发出 27 和 39 次请求。若计入全部 6 对，交付差的下界为零，动态组已结费用也更高（`$0.2600` 对 `$0.2109`）。结论仍为 `HOLD_FORMAL_PROMOTE`，保留现有基线。

这些数字来自历史运行。仓内离线测试验证执行机制，无法复算线上账单。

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

- v0.1–v0.2 已实现工作区隔离、写入恢复、目标级验收和策略对照。
- v0.3–v0.3.3 已加入动态决策、输出限额、宿主补验、预算预检和单次收尾。交付条件满足时，收尾提示要求先写交付结论。
- 下一步扩大有效配对样本，检查公开补验遗漏的失败场景。

## 许可证

MIT，详见 [LICENSE](LICENSE)。
