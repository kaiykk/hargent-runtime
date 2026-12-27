# hargent-runtime

English | [中文](README_zh.md)

[![TypeScript 5.9](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square)](package.json)
[![Node.js >=22.19](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?style=flat-square)](package.json)
[![Tests: Vitest](https://img.shields.io/badge/Tests-Vitest-6E9F18?style=flat-square)](test/)
[![License: MIT](https://img.shields.io/badge/License-MIT-1F6F5B?style=flat-square)](LICENSE)
[![Companion Eval: agent-verdict](https://img.shields.io/badge/Companion%20Eval-agent--verdict-2B5B84?style=flat-square)](https://github.com/kaiykk/agent-verdict)

`hargent-runtime` is a TypeScript runtime for multi-turn coding agents working on real Git repositories. It enforces separate host boundaries for code edits, test runs, and patch export so stale test passes or build artifacts cannot leak into the final diff.

Execution lives in this repository. Black-box grading and benchmark runs live in the companion harness, [`kaiykk/agent-verdict`](https://github.com/kaiykk/agent-verdict).

## Architecture

![hargent-runtime architecture](docs/assets/architecture.svg)

Both `--policy fixed` (deterministic baseline) and `--policy adaptive` (budget-aware routing) run inside the same host-enforced execution boundary:

- Copies the target repository into an isolated workspace under `~/.hargent-cli/tasks/<taskId>/workspace/`, stripping `.env*`, `*.pem`, `*.key`, and `.ssh/*` while leaving the source repo untouched.
- Mounts inspection paths read-only (`:ro`) and runs builds and tests in disposable `--network=none --cap-drop=ALL` CoW snapshots. Durable edits go exclusively through host-side `authorized_write`, `authorized_edit`, and `authorized_delete` with symlink checks and SHA-256 read-before-write verification.
- Guards writes with a single-writer lock and an `fsync`'d write-ahead log (WAL) holding SHA-256 pre-images. If a process dies mid-write, open write intents pause for explicit `recover` rather than replaying silently.
- Binds verification records to `(targetId, specVersion, workspaceTreeSha)` so any later edit or new requirement revokes stale grants and invalidates earlier passes. The target-scoped release gate requires `>0` passing behavioral tests, rejects zero-test exits, and flags added `skip` markers or net deleted assertions.
- At each turn boundary, picks the next step (explore, edit, verify, repair, or stop) while the gateway reserves inference budget in the WAL before every upstream API call.

`checkpoint export` and `checkpoint restore` snapshot workspace state, active grants, and remaining budget so `fixed` and `adaptive` policies can be compared from identical starting points. A compact adapter bundle in `packages/dsh-plugin` checks that the core control plane also runs outside the standalone CLI. WAL record formats, sandbox isolation details, and checkpoint contracts are documented in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quickstart

Requires Node.js `>=22.19` and `pnpm`. Docker (or Colima on macOS) with a local image is only needed for live `--network=none` tasks and Docker test suites; the offline tests below run without a container daemon.

```bash
pnpm install --frozen-lockfile && pnpm typecheck && pnpm build

# Zero-Docker offline test suite (8 suites)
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

This builds `dist/packages/cli/src/bin.js` and the `dsh-plugin` adapter bundle, then runs the 8 offline suites covering budget governance, ownership checks, the loopback gateway, control-plane invariants, git-tracked ignored paths, and fault-fixture replay. Remaining suites under `test/` exercise live Docker isolation and CoW snapshots.

### Run a task

Export `HARGENT_API_KEY` (or `DEEPSEEK_API_KEY`) and set `HARGENT_DOCKER_IMAGE` to an already-pulled local image. The runtime never auto-reads `.env` files, never injects API keys into containers, and never pulls images in offline mode.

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

`start` creates the isolated workspace and writes `action-log.jsonl` under `~/.hargent-cli/tasks/<taskId>/` (override with `--state-dir`). If `/path/to/repo` has uncommitted changes, `start` exits with code `2` unless you pass `--from-head` (isolate committed `HEAD`) or `--snapshot-dirty` (copy non-sensitive dirty files).

Switch policies with `--policy adaptive`, or invoke the [`scripts/hargent-fixed.sh`](scripts/hargent-fixed.sh) and [`scripts/hargent-adaptive.sh`](scripts/hargent-adaptive.sh) wrappers. `export-patch` refuses with exit code `2` until `Review Readiness` reaches `ready_for_review`; passing `--allow-unready` overrides the gate and stamps the delivery status `DRAFT_UNVERIFIED`.

See [docs/CLI_USAGE.md](docs/CLI_USAGE.md) for `continue`, `review`, `signoff`, `recover`, `checkpoint export/restore`, `export-fault-fixture`, interactive `chat`, and exit codes.

## Evaluation and Sandbox Overhead

`hargent-runtime` keeps execution and grading decoupled. The companion harness [`agent-verdict`](https://github.com/kaiykk/agent-verdict) scores runs strictly through read-only artifacts: sanitized WAL and decision JSONL logs, exported checkpoints, and final patches. It breaks results down into `code pass`, `fresh verification evidence`, `policy compliance`, `full delivery`, and cost per reliable pass (`$/pass^k`).

Early audits found agents often passed unit tests without fresh verification evidence on the final tree, or got a local green run that failed independent checks. That gap is why the release gate checks freshness and assertion integrity, and why we run paired `fixed` vs `adaptive` evaluations. Live paired model benchmarks are still running, so no pass-rate lift is claimed here. Before writing JSONL logs to disk, the runtime strips raw prompts, host paths, and secrets; `agent-verdict` projects those records into OpenTelemetry spans.

Copy-on-Write snapshots plus read-only dependency projection leave the authoritative workspace bit-for-bit unchanged and cut end-to-end disposable verification from 7.4s to 1.4s on macOS APFS (`5.3–5.9×`) and from 1.26s to 0.88s on Linux ext4 (`1.43×`).

## Repository Layout

| Path | Contents |
| --- | --- |
| [`packages/core/src/`](packages/core/src/) | Framework-agnostic WAL log, write authorization, release gate, budget-aware decision policy, checkpoints, fault-fixture export, and log sanitization |
| [`packages/cli/src/`](packages/cli/src/) | Standalone CLI runtime: turn loop, restricted loopback gateway, `--network=none` CoW Docker sandbox, host writer, and recovery commands |
| [`packages/dsh-plugin/src/`](packages/dsh-plugin/src/) | Cross-host adapter bundle running core control-plane checks outside the standalone CLI |
| [`scripts/`](scripts/) | Fixed/adaptive policy wrappers (`hargent-fixed.sh`, `hargent-adaptive.sh`) and adapter bundle builder |
| [`test/`](test/) | Unit, control-plane, gateway, sandbox isolation, WAL crash-recovery, and fault-fixture replay test suites |
| [`docs/`](docs/) | Architecture notes ([ARCHITECTURE.md](docs/ARCHITECTURE.md)), CLI reference ([CLI_USAGE.md](docs/CLI_USAGE.md)), and SVG diagrams |

## Roadmap

- `v0.1` (done): Core runtime governance. Ships isolated working copies, disposable `--network=none` CoW sandboxes, scoped host writes with WAL crash recovery, the target-scoped release gate, fault-fixture export, and deterministic checkpoints.
- `v0.2` (in progress): Budget-aware test-time decisions. Paired live benchmarks of `fixed` vs `adaptive` policies under WAL-reserved inference budgets via [`agent-verdict`](https://github.com/kaiykk/agent-verdict).
- `v0.3` (planned): Eval-gated extensions. Turn-level Context Engineering, Scoped Memory (enabled only when net-positive on `$/pass^k`), a Governed MCP tool boundary under the existing sandbox and write controls, and a lightweight Trace/Cost Viewer over sanitized JSONL logs.

## License

MIT. See [LICENSE](LICENSE).
