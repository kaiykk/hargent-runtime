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

### Dynamic policy

Start a new task with both `HARGENT_CP_DYNAMIC_DECISION=1` and `--policy adaptive`. Look for `weightsVersion: "v2"` in the decision record.

- Reading new code, changing the tree or getting a new verification result counts as strong progress. Different shell output alone counts as weak progress. When exploration stalls, the host can block `bash` for a turn (`ADMISSION_NARROWED`) while keeping targeted reads and authorized edits available.
- `ToolOutputGate` sends raw output to the host parser before clipping the model's copy to `24,576 B` per batch. Repeats get a `DUPLICATE_OF` marker. The model can fetch lines from a long result with `SP_REF` and `read_spool_slice`.
- Once required checks pass, the host can run a distinct public sibling check for Python, TypeScript or Go (`HOST_SUPPLEMENTARY_VERIFY`). It can veto delivery but cannot satisfy a required target.
- After a green run, a denied write can trigger one `FINALIZE_ONLY` request with `tool_choice="none"`. The host checks for both an unchanged code tree and the absence of a matching write intent. It consumes the opportunity atomically with the request reservation.
- The gateway checks the worst-case reservation in fixed units of `1e-8` USD before sending. It pauses if the request would exceed the cap and never retries a deterministic budget `429`.

## Quickstart

Requires Node.js `>=22.19` and `pnpm`. Docker (or Colima on macOS) with a local image is only needed for live `--network=none` tasks and Docker test suites; the offline tests below run without a container daemon.

```bash
pnpm install --frozen-lockfile && pnpm typecheck && pnpm build

sh scripts/test-offline.sh
```

The build writes `dist/packages/cli/src/bin.js` and the DSH plugin bundle. The [offline script](scripts/test-offline.sh) sets `AEH_ROOT=/nonexistent` and runs the standalone suites. A full `pnpm test` also runs tests that require Docker.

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

## Paired evaluations

Across 55 historical runs, cached input accounted for `89.69%` of tokens and `7.54%` of spend. Output accounted for `3.89%` of tokens and `65.47%` of spend. These shares cover 603 settled requests and exclude two pending requests.

A separate exploratory comparison covered 30 runs across Python, TypeScript and Go. Four runs in the final six pairs were invalid. In the three pairs with two valid runs, adaptive delivered `2/3` tasks on 27 requests and fixed delivered `0/3` on 39. Across all six pairs, the lower bound on the delivery difference was zero and settled spend was higher for adaptive (`$0.2600` vs `$0.2109`). The baseline stays in place (`HOLD_FORMAL_PROMOTE`).

These are historical observations. The offline tests exercise the mechanisms and cannot reconstruct the live bills.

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

- v0.1–v0.2 introduced isolated workspaces, write recovery, target checks and policy comparisons.
- v0.3–v0.3.3 added dynamic routing, bounded output, sibling checks, budget preflight and one-shot finalization. When delivery is allowed, the prompt now asks for the delivery statement first.
- Next, collect more complete pairs and check which failures public sibling tests miss.

## License

MIT. See [LICENSE](LICENSE).
