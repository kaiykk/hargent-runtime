# Hargent Runtime Architecture

The CLI owns the working copy, runs verification and records every durable edit. The core decides which actions the host may take next. [agent-verdict](https://github.com/kaiykk/agent-verdict) grades the resulting patch independently.

![hargent-runtime Modular Coding Agent Harness Architecture](assets/architecture.svg)

---

## 1. Package Boundaries & Dependency Discipline

| Package | Responsibility | Strict Boundary |
|---|---|---|
| `packages/core` | Framework-agnostic WAL event log, write authorization logic, verification freshness, target-scoped release gate, decision engine, checkpoint schema, fault-fixture export, secret sanitization. | Zero imports of `@earendil-works/pi-coding-agent`, `dsh`, Docker, or benchmark grader fields (`patch`, `test_patch`, `FAIL_TO_PASS`). Zero repo-name or task-name special cases. |
| `packages/cli` | Standalone governed Coding Agent CLI (`enforced` host mode): Pi SDK turn driver, loopback restricted inference gateway, `--network=none` Docker sandbox with CoW snapshots, sole host write channel, checkpoint export/restore, and recovery commands. | Never mutates the user's source Git repository directly; operates on an isolated working copy under `<stateDir>/tasks/<taskId>/workspace/`. |
| `packages/dsh-plugin` | Lightweight cross-host control-plane adapter proving core invariants can attach to external agent hosts. | Built as a single-file ESM bundle with SHA-256 `manifest.json` and `AEH_PLUGIN_LAUNCH_ID` startup receipt; honestly reports enforcement level based on registered hooks. |

---

## 2. Layer 1 · Hard Execution Constitution (`Stable` · Enforced in Code)

Regardless of `--policy fixed` or `--policy adaptive`, every tool call, decision policy, and Layer 3 extension passes through four non-bypassable subsystems:

### 2.1 Single-Writer WAL & Crash-Idempotent Recovery
- **Source**: `packages/core/src/action-log.ts`, `packages/cli/src/durable-actions.ts`, `packages/cli/src/pre-image.ts`, `packages/cli/src/task-service.ts`
- **Verification**: `test/pr1-wal-recovery.test.ts` (8 fault-injection classes `F1–F8`)

All durable state transitions (`TASK_CREATED`, `TASK_PAUSED`, `TASK_ABORTED`, `EXTERNAL_CHANGE_ADOPTED`, `REQUIREMENT_ADDED`, `AUTH_GRANTED`, `AUTH_REVOKED`, `CONTAINER_STARTED`, `CONTAINER_STOPPED`, `REQUEST_RESERVED`, `REQUEST_SETTLED`, `ACTION_INTENT`, `ACTION_COMMITTED`, `ACTION_ABORTED`, `VERIFICATION_RECORDED`, `RECOVERY_DECISION_RECORDED`) are appended and `fsync`'d to `action-log.jsonl` under an exclusive `O_CREAT|O_EXCL` `task.lock`. `task.json` is a deterministic projection of the log.

On recovery after `kill -9` or power loss:
1. Acquire `task.lock.reclaim` if the prior lock owner PID is dead.
2. Read the complete log prefix for any unpaired `CONTAINER_STARTED(containerId)`, stop/kill the orphan container, and verify `docker inspect` reports `Running=false` or `No such object`.
3. Take over `task.lock`, quarantine any half-written trailing JSON line to `action-log.corrupt-tail.<ts>`, then append and `fsync` `CONTAINER_STOPPED`.
4. If an `ACTION_INTENT` remains open without `ACTION_COMMITTED`, suspend in `AWAITING_RECOVERY_DECISION` instead of blindly replaying. Verified SHA-256 pre-images allow explicit `recover --rollback-pre-intent` for file writes; external commands forbid automatic rollback.

![Crash-Idempotent Write Protocol and Recovery](assets/lifecycle-recovery.svg)

### 2.2 Isolated Shell Sandbox & Sole Host Write Channel
- **Source**: `packages/cli/src/docker-sandbox.ts`, `packages/cli/src/authorized-writer.ts`, `packages/core/src/write-authorization.ts`, `packages/cli/src/workspace-manager.ts`
- **Verification**: `test/pr2-write-auth-isolation.test.ts`, `test/pr5a-fast-snapshot.test.ts`, `test/pr5a-monorepo-deps.test.ts`, `test/pr5a-git-tracked-ignored.test.ts`, `test/pr5a-live-runtime-hardening.test.ts`

- **Shell never mounts a writable authoritative tree**: Localize/inspection runs read-only (`:ro`). Build, test, and diagnostic bash commands run in a disposable `--network=none --cap-drop=ALL --security-opt=no-new-privileges` copy using Copy-on-Write (`cp -a -c` on APFS, `--reflink=auto` on Linux) plus read-only dependency projection where safe. Build caches (`__pycache__`, `.pytest_cache`, `dist/`, `node_modules/.cache`) work normally inside the disposable container without contaminating the delivery diff.
- **Sole durable write path**: File mutations flow strictly through host-side `authorized_write` / `authorized_edit` / `authorized_delete` with per-segment `O_NOFOLLOW`/`lstat` symlink defense, read-before-write SHA-256 verification, and atomic rename.
- **Proposal vs. Grant separation**: The model proposes a read-only `WriteScopeProposal`; the host issues an intersection `WriteAuthorizationGrant` (`denyGlobs` take precedence, protecting existing tests, `.git/`, CI workflows, and lockfiles by default). Requirement changes (`continue`, `review`, `resume --message`) or external edits write `AUTH_REVOKED` and increment `specVersion`, invalidating stale grants and stale test passes.

### 2.3 Target-Scoped Release Gate & Fault-Fixture Export
- **Source**: `packages/core/src/release-gate.ts`, `packages/core/src/verification.ts`, `packages/core/src/evidence-validity.ts`, `packages/core/src/fault-fixture.ts`
- **Verification**: `test/pr3-release-gate.test.ts`, `test/regressions/fault-fixture-replay.test.ts`

`evaluateReleaseGate()` is the single completion authority across CLI and decision routing. Verification records are keyed by `(targetId, specVersion, workspaceTreeSha)`. `ready_for_review` / `COMPLETE_DELIVER` requires all four rows simultaneously:

| Gate Row | Required Condition | Failure State |
|---|---|---|
| **1. Build & Behavioral Targets** | Every required target's latest run on current `(specVersion, workspaceTreeSha)` passed: `behavioral_test` strictly requires `test_pass` with `>0` tests and `!zeroTestsDetected` (rejecting `command_only`, `no_tests`, and "A failed then B passed" masking); `build` targets accept a clean exit-0 `command_only` run. | `needs_verification` / `failed` |
| **2. Evidence Integrity** | Zero assertion weakening (`skip`, net deleted assertions/tests), zero post-verification edits, zero open crash intents. | `stale` / `evidence_compromised` / `blocked_recovery` |
| **3. Actionable Conventions** | All trusted `actionable_convention` targets pass (human-only PR etiquette separated into non-blocking clauses). | `convention_gap` |
| **4. Human Sign-off** | Zero unmapped free-text or `humanSignoffClauses` pending sign-off. | `awaiting_human_signoff` |

Model-authored tests are tagged `supplementary_agent_test` and cannot substitute for a trusted acceptance target. Exporting an unready patch (`--allow-unready`) explicitly marks `deliveryStatus: "DRAFT_UNVERIFIED"`.

---

## 3. Decisions and inference budgets (v0.3–v0.3.5)

Start with `HARGENT_CP_DYNAMIC_DECISION=1` and `--policy adaptive` to persist the dynamic policy on the task. The [decision engine](../packages/core/src/decision-engine.ts) records `weightsVersion` so a replay can distinguish [v2](../packages/core/src/policy-weights.v2.json) from the earlier scoring path. Both policies use the same release gate.

### Startup and empty diffs

[`verifyDockerEnvironment`](../packages/cli/src/docker-sandbox.ts) gives `docker info` and `docker image inspect` a shared deadline. By default, each probe can try up to three times, with a 20-second attempt limit and 60 seconds total, including backoff. Only `ETIMEDOUT` qualifies for retry. A missing image fails immediately.

At a clean stop with no tools, no diff and a trusted manifest, [the turn controller](../packages/cli/src/turn-decisions.ts) runs each outstanding required check once per spec version, workspace digest and target under either policy. Read-only turns, workspace drift and pending recovery block this path. A failed check leaves the task waiting for the user. Even a pass cannot trigger `COMPLETE_DELIVER` with an empty diff.

### Exploration before the first edit

[Working-set progress](../packages/core/src/working-set-progress.ts) tracks newly read ranges, tree changes, verification outcomes and verified hypotheses. Any of these can count as strong progress. A distinct, complete, nonempty shell result counts as weak progress. Replays and repeated output give zero gain. Opaque or legacy observations can remain unknown.

When progress stalls or the exploration allowance runs out, the host can narrow the next turn to locating or editing the relevant code. It rejects exploratory shell calls before logging an `ACTION_INTENT` (`ADMISSION_NARROWED`, exit 126). Sustained lack of progress can lead to `ESCALATE_HUMAN`.

### One tool result, two readers

[ToolOutputGate](../packages/cli/src/tool-output-gate.ts) parses raw test output before truncation. An incomplete stream cannot prove a pass. The model receives at most `24,576 B` of UTF-8 per batch. An eligible repeat on the same tree becomes a `DUPLICATE_OF` reference. For a long response, `SP_REF` points to a task-local spool. Each `read_spool_slice` returns at most `8,192 B` and grants no write access.

### After required checks pass

[Sibling selection](../packages/cli/src/host-sibling-verify.ts) considers trusted optional targets and authorized public test roots. It excludes required commands and requires a compatible runner for Python, TypeScript or Go. A different command can still cover some of the same code. The host runs `HOST_SUPPLEMENTARY_VERIFY` when eligible. A veto can send the task back for repair. A pass neither replaces nor refreshes required evidence.

The [post-check classifier](../packages/cli/src/post-check-command.ts) distinguishes inspection from commands that may change state. For a rejected edit, the host pairs the tool events with the WAL and checks both the absence of a write intent and an unchanged code tree. A qualifying `READ_REQUIRED` or `WRITE_DENIED` after green can arm one `FINALIZE_ONLY` request bound to the current task version and tree. The gateway uses `tool_choice="none"`. It consumes the allowance in the same WAL record as `REQUEST_RESERVED` via `consumeFinalization`. A preflight refusal leaves the allowance intact. On `COMPLETE_DELIVER`, both ordinary and tool-free prompts ask for the delivery statement first.

### Request accounting

[Budget preflight](../packages/core/src/budget-preflight.ts) clamps the output limit and calculates reservations in `1e-8` USD units. At the standard rates the upper bound is `30 × (max(sentBytes, forwardedBytes) + 512) + 120 × outputLimit`. Unsettled reservations survive turn boundaries. The gateway can pause locally with `paused_budget_limit` (exit 3) before dispatch. A deterministic budget `429` stops retries, including automatic compaction retries.

### What the measurements cover

The [paired results](../README.md#paired-evaluations) separate 55 historical traces from 46 live runs across six batches. In v0.3.2, the three valid pairs took 46 adaptive and 66 fixed tool steps. Over all six planned pairs the delivery gap was bounded by `[0, 4]/6`. In v0.3.5, both policies delivered all three tasks. These small samples leave the fixed baseline in place.

## 4. Planned extensions

Memory retrieval, additional tool adapters and a trace viewer remain separate proposals. The next evaluation needs more complete pairs and better coverage of failures missed by public checks.
