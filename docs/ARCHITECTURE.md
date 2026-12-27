# Hargent Runtime Architecture

`hargent-runtime` is a three-layer modular Coding Agent Harness: a non-bypassable **Execution Constitution** at the base (Layer 1), a **Budget-Aware Test-Time Decision Engine** in the middle (Layer 2), and **Eval-Gated Harness Extension Slots** on top (Layer 3), physically decoupled from the independent evaluation plane ([`agent-verdict`](https://github.com/kaiykk/agent-verdict)).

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

## 3. Layer 2 · Budget-Aware Test-Time Decision Engine (`Active`)

- **Source**: `packages/core/src/decision-engine.ts`, `packages/core/src/policy-weights.v1.json`, `packages/cli/src/turn-decisions.ts`, `packages/cli/src/restricted-gateway.ts`
- **Verification**: `test/pr4-decision-engine-budget.test.ts`, `test/pr5-checkpoint-primitive.test.ts`

At every tool-completion / turn boundary, `TestTimeDecisionEngine.decide(state)` logs a sanitized `{decisionSeq, stateVector, legalActions, scores, chosenAction, actualExecutedAction}` record (zero raw prompts, host paths, or secrets).

### Routing (R1–R5) → Budget-Conditioned Utility Scoring
1. **R1 (Constitution Fence)**: Unclosed crash intent or missing authorization → suspend / escalate.
2. **R2 (Required Verification First)**: Code edited and `unrunRequiredTargets > 0` → `RUN_REQUIRED_VERIFY` using reserved verification budget.
3. **R3 (Failure Triage)**: `failedRequiredTargets > 0` or compromised evidence → score `{BOUNDED_REPAIR, EXPLORE_TARGETED, ESCALATE_HUMAN}` (strips `BOUNDED_REPAIR` once `sameFailureStreak >= 2` or budget is exhausted).
4. **R4 (Optional Verification vs. Handover)**: All required targets green → if `untestedModifiedModules > 0` or `runnableOptionalChecks > 0`, score `{EXPAND_VERIFY, FINISH_OR_HANDOFF}` against budget pressure:
   $$\text{pressure}(a) = \frac{\text{estRequests}(a)}{\max(1, B_{\text{alloc}})} + 0.5 \cdot \frac{\text{estWallSec}(a)}{\max(1, W_{\text{alloc}})}$$
   Ample remaining budget or high untested-module risk selects `EXPAND_VERIFY`; tightening budget deterministically switches to `FINISH_OR_HANDOFF` → `evaluateReleaseGate()`.
5. **R5 (Pre-Edit Exploration vs. Implementation)**: Protected for `minExploreSteps = 2` before no-gain escalation applies; scores `{EXPLORE_TARGETED, PATCH_IMPLEMENT, ESCALATE_HUMAN}`.

### Pre-Send Durable Budget Conservation & Checkpoint Primitive
- Before sending any upstream HTTP inference request (including retries), `restricted-gateway.ts` persists and `fsync`s `REQUEST_RESERVED(requestSeq)` to the WAL and deducts budget upfront. Zero remaining budget rejects startup with `0` upstream requests; unsettled requests after a crash conservatively remain deducted.
- `hargent checkpoint export/restore` snapshots the controlled workspace, WAL cursor, Pi session checkpoint offset, active grants, and remaining local budget so [`agent-verdict`](https://github.com/kaiykk/agent-verdict) can run reproducible paired policy evaluations over read-only contracts.

---

## 4. Layer 3 · Modular Harness Extension Slots (`Planned`)

Designed as clean, eval-gated extension boundaries above Layer 1 and Layer 2:
- **Context Engineering Slot**: Turn-level context packaging, explicit token budgeting, and compaction strategies sitting directly upstream of the turn driver (repo convention pointer discovery is already implemented without auto-loading untrusted rule bodies).
- **Eval-Gated Memory Slot**: Cross-turn/cross-task retrieval interface gated by `agent-verdict` paired `$/pass^k` evaluations so memory is only enabled when it beats a no-memory baseline net of harness tax.
- **Governed MCP Adapter Slot**: Wraps external MCP tools under Layer 1's authorization, read-only vs. disposable execution boundary, and WAL audit log.
- **Observability Viewer Slot**: Lightweight timeline and cost/decision breakdown UI consuming the existing sanitized WAL & decision records.
