import { checkDigest, supplementaryOutcome } from "./host-sibling-verify.js";
import { limits } from "../../core/src/working-set-progress.js";
import { exportCheckpoint, restoreCheckpoint } from "./checkpoint.js";
import fs from "node:fs";
import path from "node:path";
import {
  TaskLockBusyError,
  buildFaultFixture,
  capNano,
  buildReleaseGateInput,
  commandTargetId,
  readLogPrefix,
  targetCommand,
  validateTrustedManifest,
  type TrustedRequirementManifest, type TrustedAcceptanceTarget,
  TaskStore,
  atomicWrite,
  sanitizeUnknown,
  truncateSanitized,
  detectTurnExecutionMode,
  type HostWritePolicy,
  type RecoveryDecision,
  type TurnRecord,
  type DecisionPolicy,
  buildActiveTaskContract,
  computeRequirementsDigest,
  evaluateDeliveryStatus,
  generateTaskId,
  redactSecrets,
  validateUpstreamConfig,
  type DeliveryAssessment,
  type RepoConventionsStatus,
  type RequirementKind,
  type SanitizedTaskEvent,
  type TaskLockHandle,
  type TaskLockOperation,
  type TaskRecord,
  type TurnKind,
  type TurnStopReason,
  type VerificationInterruptSignal,
  type VerificationRecord,
} from "../../core/src/index.js";
import { DurableActions, actionKey } from "./durable-actions.js";
import { pinRoot, restorePreImage, verifyPreImage } from "./pre-image.js";
import { runPiAgentTurn } from "./agent-driver.js";
import {
  quiesceContainer,
  removeSnapshotDir,
  runVerificationInSandbox,
  startSandboxContainer,
  verifyDockerEnvironment,
  type RunningSandbox,
  type RunVerificationOptions,
} from "./docker-sandbox.js";
import { CliRestrictedGateway } from "./restricted-gateway.js";
import {
  WorkspaceGuardError,
  checkSourceRepoDrift,
  computeWorkspaceDigest,
  createControlledWorkspace,
  discoverWorkspaceConventionEntries,
  writeExport,
  getWorkspaceDiff,
} from "./workspace-manager.js";

export interface InferenceRuntimeOptions {
  policy?: DecisionPolicy;
  enableExplorationGovernor?: boolean;
  readOnlyTurn?: boolean;
  apiKey?: string;
  upstreamUrl?: string;
  allowLocalUpstream?: boolean;
  model?: string;
  requiredEffort?: string;
  maxRequests?: number;
  maxCostUsd?: number;
  maxOutputTokens?: number;
}

export interface StartTaskInput extends InferenceRuntimeOptions {
  dynamicDecision?: boolean;
  writePolicy?: HostWritePolicy;
  trustedManifest?: TrustedRequirementManifest;
  repoPath: string;
  taskPrompt: string;
  dockerImage: string;
  containerWorkdir?: string;
  fromHead?: boolean;
  snapshotDirty?: boolean;
  copyDeps?: boolean;
  verifyCmd?: string;
  verifyTimeoutSec?: number;
  maxAgentTurns?: number;
  wallTimeoutSec?: number;
  memoryMb?: number;
  cpus?: number;
  abortSignal?: AbortSignal;
}

export interface ContinueTaskInput extends InferenceRuntimeOptions {
  taskId: string;
  kind: Exclude<TurnKind, "initial">;
  message: string;
  acceptExternalChanges?: boolean;
  verifyCmd?: string;
  verifyTimeoutSec?: number;
  maxAgentTurns?: number;
  wallTimeoutSec?: number;
  memoryMb?: number;
  cpus?: number;
  abortSignal?: AbortSignal;
}

export interface VerifyTaskInput {
  taskId: string;
  targetId?: string;
  command?: string;
  timeoutSec?: number;
  acceptExternalChanges?: boolean;
  memoryMb?: number;
  cpus?: number;
  abortSignal?: AbortSignal;
}

interface InternalVerifyTaskInput extends VerifyTaskInput {
  sibling?: TrustedAcceptanceTarget;
  extraSecrets?: readonly string[];
  abortSignal: AbortSignal;
  deadlineMs?: number;
}

export interface TaskActionResult {
  task: TaskRecord;
  assessment: DeliveryAssessment;
  verification?: VerificationRecord;
}

function nextVerificationId(verifications: readonly VerificationRecord[]): string {
  let maxNum = verifications.length;
  for (const v of verifications) {
    const m = /^v-(\d+)$/.exec(v.id);
    if (m?.[1]) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > maxNum) {
        maxNum = n;
      }
    }
  }
  return `v-${maxNum + 1}`;
}

function resolveApiKey(explicit?: string): string {
  // Strictly process environment or explicit flag; NEVER auto-reads .env files.
  return (explicit ?? process.env.HARGENT_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? "").trim();
}

function resolveUpstreamUrl(explicit?: string): string {
  return (explicit ?? process.env.HARGENT_UPSTREAM_URL ?? "https://api.deepseek.com").trim();
}

function resolveAllowLocalUpstream(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  return process.env.HARGENT_ALLOW_LOCAL_UPSTREAM === "1";
}

function resolveDockerImage(explicit?: string): string {
  return (explicit ?? process.env.HARGENT_DOCKER_IMAGE ?? "").trim();
}

function isPausedStopReason(reason: TurnStopReason): boolean {
  return (
    reason === "paused_signal" ||
    reason === "paused_max_turns" ||
    reason === "paused_escalation" ||
    reason === "paused_budget_limit" ||
    reason === "paused_request_limit" ||
    reason === "paused_timeout"
  );
}

function normalizeContainerRelativePath(rawPath: string, containerWorkdir: string): string | null {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) return null;
  const workdirNorm = path.posix.normalize(containerWorkdir || "/workspace").replace(/\/+$/, "");
  let rel: string;
  if (trimmed.startsWith("/")) {
    const absNorm = path.posix.normalize(trimmed);
    if (absNorm === workdirNorm) return null;
    if (!absNorm.startsWith(`${workdirNorm}/`)) return null;
    rel = absNorm.slice(workdirNorm.length + 1);
  } else {
    rel = path.posix.normalize(trimmed).replace(/^\.\//, "");
  }
  if (!rel || rel === "." || rel.startsWith("../") || rel === "..") return null;
  return rel;
}

interface PendingConventionRead {
  readonly scopeKey: string;
  readonly callId: string | null;
  readonly normalizedPath: string | null;
  state: "pending" | "resolved" | "ambiguous_rejected";
}

/**
 * Deterministically pairs `read` `tool_start`/`tool_end` events to identify convention files
 * that were genuinely read without error:
 * - Prefers exact same-turn `(turn, agentTurn, callId)` matching when native `details.callId` is present.
 * - Rejects colliding duplicate `callId` within the same `(turn, agentTurn)` and never pairs across turns.
 * - For legacy records without `callId`, allows pairing ONLY when there is a single unambiguous
 *   unmatched legacy `read` call in the exact same `(turn, agentTurn)` (both `turn` and `agentTurn`
 *   present); multiple unmatched calls in the same `(turn, agentTurn)` are rejected as ambiguous.
 */
export function collectInspectedConventionFilesFromEvents(
  events: readonly SanitizedTaskEvent[],
  discoverableFiles: readonly string[],
  containerWorkdir: string,
): string[] {
  if (discoverableFiles.length === 0) return [];

  const discoverableSet = new Set(discoverableFiles);
  const inspectedSet = new Set<string>();
  const readsByScope = new Map<string, PendingConventionRead[]>();
  const callByScopeAndId = new Map<string, PendingConventionRead | "ambiguous">();

  for (const ev of events) {
    if (ev.type !== "tool_start" && ev.type !== "tool_end") continue;
    const details = (ev.details ?? {}) as Record<string, unknown>;
    const tool = typeof details.tool === "string" ? details.tool : "";
    if (tool !== "read") continue;

    const turnNum = typeof ev.turn === "number" ? ev.turn : null;
    const agentTurnNum = typeof details.agentTurn === "number" ? details.agentTurn : null;
    if (turnNum === null || agentTurnNum === null) continue;
    const scopeKey = `${turnNum}:${agentTurnNum}`;

    const rawCallId = typeof details.callId === "string" ? details.callId.trim() : "";
    const callId = rawCallId.length > 0 ? rawCallId : null;

    if (ev.type === "tool_start") {
      const args = details.args as { path?: unknown } | undefined;
      const normalizedPath =
        typeof args?.path === "string"
          ? normalizeContainerRelativePath(args.path, containerWorkdir)
          : null;
      const entry: PendingConventionRead = {
        scopeKey,
        callId,
        normalizedPath,
        state: "pending",
      };

      const scopeReads = readsByScope.get(scopeKey) ?? [];
      scopeReads.push(entry);
      readsByScope.set(scopeKey, scopeReads);

      if (callId !== null) {
        const scopedIdKey = `${scopeKey}:${callId}`;
        const existing = callByScopeAndId.get(scopedIdKey);
        if (existing) {
          if (existing !== "ambiguous" && existing.state === "pending") {
            existing.state = "ambiguous_rejected";
          }
          entry.state = "ambiguous_rejected";
          callByScopeAndId.set(scopedIdKey, "ambiguous");
        } else {
          callByScopeAndId.set(scopedIdKey, entry);
        }
      }
      continue;
    }

    // ev.type === "tool_end"
    if (callId !== null) {
      const scopedIdKey = `${scopeKey}:${callId}`;
      const matched = callByScopeAndId.get(scopedIdKey);
      if (matched && matched !== "ambiguous" && matched.state === "pending") {
        matched.state = "resolved";
        if (
          details.isError === false &&
          matched.normalizedPath &&
          discoverableSet.has(matched.normalizedPath)
        ) {
          inspectedSet.add(matched.normalizedPath);
        }
      }
      continue;
    }

    // Legacy compatibility (no callId on tool_end): pair ONLY if strictly 1 pending read in this
    // exact (turn, agentTurn) and it also has no callId. Never guess among multiple unmatched calls.
    const scopeReads = readsByScope.get(scopeKey);
    if (!scopeReads || scopeReads.length === 0) continue;
    const allPending = scopeReads.filter((r) => r.state === "pending");
    if (allPending.length === 1 && allPending[0]!.callId === null) {
      const candidate = allPending[0]!;
      candidate.state = "resolved";
      if (
        details.isError === false &&
        candidate.normalizedPath &&
        discoverableSet.has(candidate.normalizedPath)
      ) {
        inspectedSet.add(candidate.normalizedPath);
      }
    } else if (allPending.length > 1) {
      for (const pending of allPending) {
        if (pending.callId === null) {
          pending.state = "ambiguous_rejected";
        }
      }
    }
  }

  return discoverableFiles.filter((f) => inspectedSet.has(f));
}

export class HargentTaskService {
  private readonly store: TaskStore;

  constructor(stateDir?: string, quiesce = quiesceContainer) {
    this.store = new TaskStore(stateDir, quiesce, task => computeWorkspaceDigest(task.workspacePath, task.workspaceBaseCommit));
  }

  public getStateDir(): string {
    return this.store.getStateDir();
  }

  public exportCheckpoint(taskId: string, out: string) {
    return exportCheckpoint(this.store, taskId, out);
  }

  public static restoreCheckpoint(from: string, stateDir: string, taskId?: string, policy?: DecisionPolicy) {
    return restoreCheckpoint(from, stateDir, taskId, policy);
  }

  private acquireTaskWriteLock(taskId: string, operation: TaskLockOperation): TaskLockHandle {
    try {
      const lock = this.store.acquireTaskLock(taskId, operation);
      try {
        // Takeover has confirmed all containers stopped. Sweep orphans, but keep an empty
        // parent stable across ordinary mounts so a VM cannot reuse a stale directory entry.
        const root = this.snapshotRoot(taskId);
        const st = fs.lstatSync(root, { throwIfNoEntry: false });
        if (st && (!st.isDirectory() || (st.mode & 0o700) !== 0o700 || fs.readdirSync(root).length > 0))
          removeSnapshotDir(root);
        return lock;
      } catch (err) {
        this.store.releaseTaskLock(lock);
        throw err;
      }
    } catch (err) {
      if (err instanceof TaskLockBusyError) {
        throw new WorkspaceGuardError("TASK_BUSY", err.message);
      }
      throw err;
    }
  }

  /** One signal scope for the entire lock lifetime, including startup and turn -> verify. */
  private async withExecution(
    taskId: string, operation: "turn" | "verify", external: AbortSignal | undefined,
    run: (signal: AbortSignal, lock: TaskLockHandle) => Promise<TaskActionResult>,
  ): Promise<TaskActionResult> {
    const controller = new AbortController();
    const onInt = () => controller.abort("SIGINT");
    const onTerm = () => controller.abort("SIGTERM");
    const onAbort = () => controller.abort("ABORT");
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    if (external?.aborted) onAbort();
    else external?.addEventListener("abort", onAbort, { once: true });

    try {
      const lock = this.acquireTaskWriteLock(taskId, operation);
      const poll = setInterval(() => { if (this.store.cancellation(taskId)) onTerm(); }, 100);
      let result: TaskActionResult;
      let cancelled: boolean;
      try {
        result = await run(controller.signal, lock);
      } finally {
        clearInterval(poll);
        cancelled = this.releaseExecution(lock);
      }
      return cancelled ? { ...result, ...this.getStatus(taskId) } : result;
    } finally {
      // The cancellation marker can be consumed synchronously before Node
      // dispatches its queued signal. Keep the handlers across one full poll
      // phase so signal-exit cannot re-raise it after the verdict is settled.
      await new Promise<void>(resolve => setImmediate(() => setImmediate(resolve)));
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      external?.removeEventListener("abort", onAbort);
    }
  }

  private snapshotRoot(taskId: string) {
    return path.join(this.store.getTaskDir(taskId), "shell-copies");
  }

  private containers(taskId: string) {
    return {
      reserve: (containerName: string) => this.store.append(taskId, { type: "CONTAINER_RESERVED", containerName }),
      started: (containerId: string, reservedName?: string) =>
        this.store.append(taskId, { type: "CONTAINER_STARTED", containerId, reservedName }),
      stopped: (containerId: string) => this.store.append(taskId, {
        type: "CONTAINER_STOPPED", containerId, reason: "shutdown", quiesced: true,
      }),
    };
  }

  private assertExecutable(taskId: string): TaskRecord {
    const { task, pendingIntent, awaitingRecoveryDecision } = this.store.project(taskId);
    if (task.status === "aborted")
      throw new WorkspaceGuardError("TASK_ABORTED", `Task "${taskId}" is aborted and cannot be resumed.`);
    if (this.store.cancellation(taskId)) {
      this.store.finishCancellation(taskId);
      throw new WorkspaceGuardError("TASK_CANCELLED", "Pending cancellation honored. Check task status.");
    }
    if (awaitingRecoveryDecision) {
      let rollback = "";
      if (pendingIntent?.sideEffectClass === "workspace_write") {
        try {
          verifyPreImage(this.store.getTaskDir(taskId), pendingIntent.actionSeq, pendingIntent.preImageRef, task.workspacePath);
          rollback = ` or hargent recover ${taskId} --rollback-pre-intent`;
        } catch { /* Only offer a verified rollback. */ }
      }
      throw new WorkspaceGuardError("AWAITING_RECOVERY_DECISION",
        `Task awaiting_recovery_decision. Inspect the workspace, then run hargent recover ${taskId} --accept-current${rollback}.`);
    }
    return task;
  }

  public recoverTask(taskId: string, decision: RecoveryDecision): TaskActionResult & { alreadyResolved: boolean } {
    if (!this.store.hasTaskData(taskId)) throw new Error(`Task "${taskId}" not found.`);
    const lock = this.acquireTaskWriteLock(taskId, "recover");
    try {
      if (this.store.cancellation(taskId)) this.store.finishCancellation(taskId);
      const state = this.store.project(taskId);
      const { task, pendingIntent: intent, recoverySeq } = state;
      if (task.status === "aborted") throw new WorkspaceGuardError("TASK_ABORTED", "Aborted tasks are terminal.");
      const idempotencyKey = `${taskId}:${state.lastActionSeq}:${decision}`;
      if (recoverySeq === undefined) {
        if (state.recoveryDecisionsBySeq.get(state.lastActionSeq)?.idempotencyKey === idempotencyKey)
          return { task, assessment: this.assessTask(task), alreadyResolved: true };
        throw new WorkspaceGuardError("NO_PENDING_RECOVERY", "No matching unresolved action.");
      }
      if (!fs.existsSync(task.workspacePath)) throw new WorkspaceGuardError("WORKSPACE_MISSING", "Workspace missing.");
      if (decision === "rollback_pre_intent") {
        if (intent?.sideEffectClass === "external_cmd")
          throw new WorkspaceGuardError("ROLLBACK_REFUSED",
            "External commands may have ignored-file or non-file side effects and cannot be rolled back.");
        if (intent?.sideEffectClass !== "workspace_write")
          throw new WorkspaceGuardError("ROLLBACK_REFUSED", "No workspace write with a verified pre-image.");
        try {
          const verified = verifyPreImage(this.store.getTaskDir(taskId), recoverySeq, intent.preImageRef, task.workspacePath);
          restorePreImage(task.workspacePath, verified);
        } catch (err) {
          throw new WorkspaceGuardError("ROLLBACK_REFUSED", `Pre-image rollback failed: ${String(err)}`);
        }
      }
      const workspaceDigest = computeWorkspaceDigest(task.workspacePath, task.workspaceBaseCommit);
      if (decision === "rollback_pre_intent" && workspaceDigest !== intent?.preWorkspaceDigest)
        throw new WorkspaceGuardError("ROLLBACK_MISMATCH", "Restored workspace digest differs. Recovery remains pending.");
      this.store.append(taskId, { type: "RECOVERY_DECISION_RECORDED", actionSeq: recoverySeq,
        decision, idempotencyKey, workspaceDigest });
      this.store.appendEvent(taskId, "recovery_decision_recorded", { actionSeq: recoverySeq, decision, workspaceDigest });
      return { ...this.getStatus(taskId), alreadyResolved: false };
    } finally { this.store.releaseTaskLock(lock); }
  }

  private ensureWorkspaceConsistency(task: TaskRecord, acceptExternalChanges?: boolean): string {
    if (!fs.existsSync(task.workspacePath)) {
      throw new WorkspaceGuardError(
        "WORKSPACE_MISSING",
        `Controlled workspace for task "${task.taskId}" is missing: ${task.workspacePath}`,
      );
    }
    pinRoot(task.workspacePath, task.workspaceRoot);
    const currentDigest = computeWorkspaceDigest(task.workspacePath, task.workspaceBaseCommit);
    if (currentDigest !== task.lastKnownWorkspaceFingerprint) {
      if (!acceptExternalChanges) {
        const diff = getWorkspaceDiff(task.workspacePath, task.workspaceBaseCommit);
        throw new WorkspaceGuardError(
          "WORKSPACE_DIVERGED",
          `Controlled workspace for task "${task.taskId}" changed outside Hargent (expected digest ${task.lastKnownWorkspaceFingerprint.slice(0, 12)}, found ${currentDigest.slice(0, 12)}; current changed files: ${diff.changedFiles.join(", ") || "(none)"}).\n` +
            `Hargent refuses to silently overwrite divergent state. Inspect with "hargent diff ${task.taskId}" and pass --accept-external-changes to explicitly adopt the current workspace state.`,
        );
      }
      const adoptedAt = new Date().toISOString();
      const previousDigest = task.lastKnownWorkspaceFingerprint;
      Object.assign(task, this.store.append(task.taskId, {
        type: "EXTERNAL_CHANGE_ADOPTED", adoptedAt, previousDigest, adoptedDigest: currentDigest,
      }, adoptedAt));
      this.store.appendEvent(task.taskId, "external_changes_accepted", { previousDigest, adoptedDigest: currentDigest });
    }
    return currentDigest;
  }

  private collectRepoConventionsStatus(task: TaskRecord): RepoConventionsStatus | undefined {
    const discoverableFiles = discoverWorkspaceConventionEntries(task.workspacePath);
    if (discoverableFiles.length === 0) return undefined;

    const events = this.store.readEvents(task.taskId);
    const inspectedFiles = collectInspectedConventionFilesFromEvents(
      events,
      discoverableFiles,
      task.containerWorkdir,
    );
    const inspectedSet = new Set(inspectedFiles);
    const uninspectedFiles = discoverableFiles.filter((f) => !inspectedSet.has(f));
    return {
      discoverableFiles,
      inspectedFiles,
      uninspectedFiles,
    };
  }

  public assessTask(task: TaskRecord): DeliveryAssessment {
    return this.inspectWorkspace(task).assessment;
  }

  private inspectWorkspace(task: TaskRecord) {
    const currentDigest = fs.existsSync(task.workspacePath)
      ? computeWorkspaceDigest(task.workspacePath, task.workspaceBaseCommit)
      : task.lastKnownWorkspaceFingerprint;
    const diff = fs.existsSync(task.workspacePath)
      ? getWorkspaceDiff(task.workspacePath, task.workspaceBaseCommit)
      : { changedFiles: [] as string[], patch: "", stat: "", excludedSensitiveUntracked: [] };
    const drift = task.detachedSource || task.status === "awaiting_recovery_decision" ? undefined :
      checkSourceRepoDrift(task.source, diff.changedFiles);
    const repoConventions = this.collectRepoConventionsStatus(task);
    const assessment = evaluateDeliveryStatus(task, currentDigest, diff.changedFiles, drift, repoConventions, diff.patch);
    return { assessment, diff };
  }

  private checkLimits(input: InferenceRuntimeOptions & { wallTimeoutSec?: number }) {
    if (input.maxCostUsd !== undefined && (!Number.isFinite(input.maxCostUsd) || input.maxCostUsd <= 0))
      throw new Error("Expected a positive finite --max-cost-usd.");
    if (input.maxOutputTokens !== undefined && (!Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens <= 0))
      throw new Error("Expected a positive integer --max-output-tokens.");
    if (!Number.isSafeInteger(input.maxRequests ?? 250) || !Number.isFinite((input.wallTimeoutSec ?? 1800) * 1000))
      throw new Error("Expected an integer request limit and a finite wall timeout.");
  }

  public async startTask(input: StartTaskInput): Promise<TaskActionResult> {
    this.checkLimits(input);
    if (!input.taskPrompt.trim()) {
      throw new Error("Config error: --task prompt must be non-empty.");
    }

    const trustedManifest = input.trustedManifest === undefined ? undefined : validateTrustedManifest(input.trustedManifest);
    const upstream = validateUpstreamConfig({
      apiKey: resolveApiKey(input.apiKey),
      upstreamUrl: resolveUpstreamUrl(input.upstreamUrl),
      allowLocalUpstream: resolveAllowLocalUpstream(input.allowLocalUpstream),
      model: input.model,
      requiredEffort: input.requiredEffort,
    });

    const dockerImage = resolveDockerImage(input.dockerImage);
    if ((input.maxRequests ?? 250) > 0 && (input.wallTimeoutSec ?? 1800) > 0 &&
        (input.maxCostUsd === undefined || capNano(input.maxCostUsd) > 0)) {
      verifyDockerEnvironment(dockerImage, {
        totalBudgetMs: Math.min(60_000, Math.max(1_000, Math.floor((input.wallTimeoutSec ?? 1800) * 1000 * 0.5))),
      });
    }

    const taskId = generateTaskId();
    return this.withExecution(taskId, "turn", input.abortSignal, async signal => {
      const workspacePath = this.store.getWorkspacePath(taskId);
      const created = createControlledWorkspace({
        sourceRepoPath: input.repoPath,
        workspacePath,
        fromHead: input.fromHead,
        snapshotDirty: input.snapshotDirty,
        copyDeps: input.copyDeps,
      });

      const now = new Date().toISOString();
      const cleanPrompt = redactSecrets(input.taskPrompt.trim(), [upstream.apiKey]);
      const task: TaskRecord = {
        schemaVersion: 1,
        trustedManifest,
        ...(input.policy === "adaptive" && (input.dynamicDecision ?? process.env.HARGENT_CP_DYNAMIC_DECISION === "1") &&
          { dynamicDecision: true }),
        policy: input.policy ?? "fixed",
        localBudget: { maxRequests: input.maxRequests ?? 250, maxWallSec: input.wallTimeoutSec ?? 1800,
          maxCostUsd: input.maxCostUsd, maxOutputTokens: input.maxOutputTokens },
        specVersion: 1,
        workspaceRoot: pinRoot(created.workspacePath),
        writePolicy: input.writePolicy ?? { allowGlobs: ["**"] },
        readOnlyTurn: input.readOnlyTurn === true || detectTurnExecutionMode(undefined, cleanPrompt) === "investigation_only",
        taskId,
        title: cleanPrompt.split("\n")[0]!.slice(0, 100),
        createdAt: now,
        updatedAt: now,
        status: "created",
        source: created.source,
        workspacePath: created.workspacePath,
        workspaceBaseCommit: created.workspaceBaseCommit,
        lastKnownWorkspaceFingerprint: created.initialDigest,
        dockerImage,
        containerWorkdir: input.containerWorkdir ?? "/workspace",
        model: upstream.model,
        requiredEffort: upstream.requiredEffort,
        upstreamMode: upstream.upstreamMode,
        copyDeps: Boolean(input.copyDeps),
        requirements: [
          {
            id: "R1",
            turn: 1,
            kind: "initial",
            text: cleanPrompt,
            status: "active",
            addedAt: now,
          },
        ],
        turns: [],
        verifications: [],
        protocolViolationsTotal: 0,
        excludedSensitiveFiles: created.excludedSensitiveFiles,
        piSessionFile: this.store.getPiSessionPath(taskId),
        notes: [],
      };

      this.store.append(taskId, { type: "TASK_CREATED", task }, now);
      this.store.appendEvent(
        taskId,
        "task_created",
        {
          sourceBaseCommit: task.source.baseCommit,
          initMode: task.source.initMode,
          dirtyAtStart: task.source.dirtyAtStart,
          dockerImage: task.dockerImage,
          model: task.model,
          upstreamMode: task.upstreamMode,
          excludedSensitiveFiles: task.excludedSensitiveFiles,
        },
        { extraSecrets: [upstream.apiKey] },
      );

      return await this.executeTurn(task, {
        kind: "initial",
        message: cleanPrompt,
        upstream,
        policy: input.policy ?? "fixed",
        enableExplorationGovernor: input.enableExplorationGovernor === true,
        maxRequests: input.maxRequests, maxCostUsd: input.maxCostUsd, maxOutputTokens: input.maxOutputTokens,
        verifyCmd: input.verifyCmd,
        verifyTimeoutSec: input.verifyTimeoutSec,
        maxAgentTurns: input.maxAgentTurns,
        wallTimeoutSec: input.wallTimeoutSec,
        memoryMb: input.memoryMb,
        cpus: input.cpus,
        abortSignal: signal,
      });
    });
  }

  public async continueTask(input: ContinueTaskInput): Promise<TaskActionResult> {
    this.checkLimits(input);
    if (!this.store.hasTaskData(input.taskId)) throw new Error(`Task "${input.taskId}" not found.`);
    return this.withExecution(input.taskId, "turn", input.abortSignal, async signal => {
      const task = this.assertExecutable(input.taskId);
      if (!task.requirements.length)
        throw new WorkspaceGuardError("MISSING_REQUIREMENTS", "Cannot resume a task without an initial requirement.");
      this.ensureWorkspaceConsistency(task, input.acceptExternalChanges);

      if (!task.detachedSource) checkSourceRepoDrift(task.source, getWorkspaceDiff(task.workspacePath, task.workspaceBaseCommit).changedFiles);
      const upstream = validateUpstreamConfig({
        apiKey: resolveApiKey(input.apiKey),
        upstreamUrl: resolveUpstreamUrl(input.upstreamUrl),
        allowLocalUpstream: resolveAllowLocalUpstream(input.allowLocalUpstream),
        model: input.model ?? task.model,
        requiredEffort: input.requiredEffort ?? task.requiredEffort,
      });

      const { remainingRequests, remainingMs, remainingCostUsd } = this.store.remainingBudget(task.taskId, input);
      if (remainingRequests > 0 && remainingMs > 0 && (remainingCostUsd ?? Infinity) > 0) {
        verifyDockerEnvironment(task.dockerImage, {
          totalBudgetMs: Math.min(60_000, Math.max(1_000, Math.floor(remainingMs * 0.5))),
        });
      }

      const nextTurnNumber = task.turns.length + 1;
      const rawMsg = input.message.trim();
      const effectiveMsg =
        rawMsg ||
        (input.kind === "resume"
          ? "Continue the task from the current controlled workspace state, satisfy all active requirements, and verify your changes."
          : "");
      if (!effectiveMsg) {
        throw new Error(`Config error: ${input.kind} requires a non-empty --message / --feedback.`);
      }

      const cleanMsg = redactSecrets(effectiveMsg, [upstream.apiKey]);
      if (input.kind === "followup" || input.kind === "review" || (input.kind === "resume" && rawMsg.length > 0)) {
        const reqKind: RequirementKind = input.kind === "review" ? "review" : "constraint";
        const requirement = {
          id: `R${task.requirements.length + 1}`,
          turn: nextTurnNumber,
          kind: reqKind,
          text: cleanMsg,
          status: "active" as const,
          addedAt: new Date().toISOString(),
        };
        Object.assign(task, this.store.append(task.taskId, { type: "REQUIREMENT_ADDED", requirement,
          readOnlyTurn: input.readOnlyTurn === true || detectTurnExecutionMode(undefined, cleanMsg) === "investigation_only",
        }));
      } else {
        // A message-less resume must not silently expand an investigation into a coding turn.
        task.readOnlyTurn = input.readOnlyTurn === true || (task.readOnlyTurn ??
          detectTurnExecutionMode(undefined, task.requirements.at(-1)?.text) === "investigation_only");
      }
      task.upstreamMode = upstream.upstreamMode;

      return await this.executeTurn(task, {
        kind: input.kind,
        message: cleanMsg,
        upstream,
        policy: input.policy ?? task.policy ?? "fixed",
        enableExplorationGovernor: input.enableExplorationGovernor === true,
        maxRequests: input.maxRequests, maxCostUsd: input.maxCostUsd, maxOutputTokens: input.maxOutputTokens,
        verifyCmd: input.verifyCmd,
        verifyTimeoutSec: input.verifyTimeoutSec,
        maxAgentTurns: input.maxAgentTurns,
        wallTimeoutSec: input.wallTimeoutSec,
        memoryMb: input.memoryMb,
        cpus: input.cpus,
        abortSignal: signal,
      });
    });
  }

  private async executeTurn(
    task: TaskRecord,
    params: {
      policy: DecisionPolicy;
      enableExplorationGovernor: boolean;
      kind: TurnKind;
      message: string;
      upstream: ReturnType<typeof validateUpstreamConfig>;
      maxRequests?: number;
      maxCostUsd?: number;
      maxOutputTokens?: number;
      verifyCmd?: string;
      verifyTimeoutSec?: number;
      maxAgentTurns?: number;
      wallTimeoutSec?: number;
      memoryMb?: number;
      cpus?: number;
      abortSignal: AbortSignal;
    },
  ): Promise<TaskActionResult> {
    const { remainingRequests, remainingMs, reservedRequestsCount, remainingCostUsd, maxCostUsd, maxOutputTokens } =
      this.store.remainingBudget(task.taskId, params);
    const turnNumber = task.turns.length + 1;
    const digestBefore = computeWorkspaceDigest(task.workspacePath, task.workspaceBaseCommit);
    const diffBefore = getWorkspaceDiff(task.workspacePath, task.workspaceBaseCommit);
    const repoConventions = this.collectRepoConventionsStatus(task);
    // Evaluate current state via Core AFTER active requirements & workspace digest are finalized,
    // omitting host sourceDrift so no host repository paths ever enter the model prompt.
    const preTurnAssessment = evaluateDeliveryStatus(
      task,
      digestBefore,
      diffBefore.changedFiles,
      undefined,
      repoConventions,
      diffBefore.patch,
    );
    const promptContract = buildActiveTaskContract(
      task,
      params.kind,
      params.message,
      diffBefore.changedFiles,
      {
        assessment: preTurnAssessment,
        currentWorkspaceDigest: digestBefore,
        repoConventions,
      },
    );

    const interrupted = () => params.abortSignal.aborted || !!this.store.cancellation(task.taskId);
    const startedAt = new Date().toISOString();
    const deadlineMs = Date.parse(startedAt) + remainingMs;
    const wallLeft = () => (deadlineMs - Date.now()) / 1000;
    if (remainingRequests > 0 && remainingMs > 0 && (remainingCostUsd ?? Infinity) > 0) {
      this.store.append(task.taskId, { type: "TURN_STARTED", policy: params.policy, hostEnforcement: "enforced",
        readOnlyTurn: task.readOnlyTurn, resume: params.kind === "resume", pid: process.pid, upstreamMode: task.upstreamMode }, startedAt);
      this.store.appendEvent(task.taskId, "turn_started",
        { kind: params.kind, policy: params.policy, turnNumber, digestBefore, hostEnforcement: "enforced", readOnlyTurn: task.readOnlyTurn },
        { turn: turnNumber, extraSecrets: [params.upstream.apiKey] });
    }

    const gateway = new CliRestrictedGateway({
      upstream: params.upstream,
      localAehGateway: task.dynamicDecision === true && params.policy === "adaptive" &&
        process.env.HARGENT_CP_AEH_CORRELATION === "1",
      allowedModels: [params.upstream.model],
      maxRequests: remainingRequests, maxCostUsd, maxOutputTokens,
      committedCostNano: () => this.store.project(task.taskId).committedCostNano,
      maxWallSec: wallLeft(),
      requestSeqOffset: reservedRequestsCount,
      reserveRequest: info => this.store.reserveRequest(task.taskId, {
        ...info, wallElapsedSec: (Date.parse(info.reservedAt) - Date.parse(startedAt)) / 1000,
      }, { maxCostUsd }),
      settleRequest: info => this.store.append(task.taskId, { type: "REQUEST_SETTLED", ...info }, info.settledAt),
      onAudit: (ev) => {
        this.store.appendEvent(task.taskId, `gateway_${ev.event}`, ev.details, {
          turn: turnNumber,
          extraSecrets: [params.upstream.apiKey],
        });
      },
    });

    let gatewayStarted = false;
    let sandbox: RunningSandbox | undefined;
    let automaticVerification: VerificationRecord | undefined;
    let turnSaved = false;

    try {
      let turnRes: Awaited<ReturnType<typeof runPiAgentTurn>>;
      let actions: DurableActions | undefined;
      const cap = gateway.exhausted() ?? ((remainingCostUsd ?? Infinity) <= 0 ? "paused_budget_limit" : undefined);
      if (interrupted() || cap) {
        turnRes = {
          stopReason: cap ?? "paused_signal",
          ...(cap === "paused_budget_limit" && { errorCategory: "local_budget_limit" as const }),
          ...(cap === "paused_request_limit" && { errorCategory: "local_request_limit" as const }),
          agentTurns: 0,
          toolCalls: 0,
          toolErrors: 0,
          assistantSummary: "",
          protocolViolations: 0,
          durationMs: 0,
        };
      } else {
        try {
          await gateway.start();
          gatewayStarted = true;
        } catch (error) {
          if (!gateway.exhausted()) throw error;
        }

        if (!interrupted() && !gateway.exhausted()) {
          sandbox = startSandboxContainer({
            snapshotRoot: this.snapshotRoot(task.taskId),
            taskId: task.taskId,
            containers: this.containers(task.taskId),
            workspacePath: task.workspacePath,
            image: task.dockerImage,
            containerWorkdir: task.containerWorkdir,
            memoryMb: params.memoryMb,
            cpus: params.cpus,
            wallTimeoutSec: wallLeft(),
          });
        }

        if (interrupted() || !sandbox || gateway.exhausted()) {
          turnRes = {
            stopReason: gateway.exhausted() ?? "paused_signal",
            agentTurns: 0,
            toolCalls: 0,
            toolErrors: 0,
            assistantSummary: "",
            protocolViolations: 0,
            durationMs: Date.now() - Date.parse(startedAt),
          };
        } else {
          actions = new DurableActions(this.store, task);
          turnRes = await runPiAgentTurn({
            sandbox,
            enableExplorationGovernor: params.enableExplorationGovernor,
            readOnlyTurn: task.readOnlyTurn,
            actions,
            decisions: {
              store: this.store, taskId: task.taskId, policy: params.policy,
              dynamic: task.dynamicDecision === true && params.policy === "adaptive",
              supplementary: async (sibling, signal) => (await this.verifyTaskInternal({
                taskId: task.taskId, sibling, memoryMb: params.memoryMb, cpus: params.cpus,
                deadlineMs, timeoutSec: limits.supplementaryWallSec,
                extraSecrets: [params.upstream.apiKey, gateway.getBridgeToken()],
                abortSignal: AbortSignal.any([params.abortSignal, signal]),
              })).verification,
              maxCostUsd,
              remainingRequests: () => remainingRequests - gateway.getRequestCount(), wallLeft,
              verify: async (targetId, signal) => {
                const result = await this.verifyTaskInternal({
                  taskId: task.taskId, targetId, memoryMb: params.memoryMb, cpus: params.cpus,
                  deadlineMs, timeoutSec: params.verifyTimeoutSec,
                  extraSecrets: [params.upstream.apiKey, gateway.getBridgeToken()],
                  abortSignal: AbortSignal.any([params.abortSignal, signal]),
                });
                const record = result.verification;
                if (record && record.command === params.verifyCmd?.trim()) automaticVerification = record;
                return record;
              },
            },
            gateway,
            piSessionFile: task.piSessionFile,
            modelId: params.upstream.model,
            promptText: task.readOnlyTurn ? "Read-only turn. Do not change files.\n" + promptContract : promptContract,
            currentTurnPromptText: params.message,
            maxAgentTurns: params.maxAgentTurns,
            wallTimeoutSec: wallLeft(),
            workspacePath: task.workspacePath,
            workspaceBaseCommit: task.workspaceBaseCommit,
            abortSignal: params.abortSignal,
            extraSecrets: [params.upstream.apiKey],
            onEvent: (type, details) => {
              this.store.appendEvent(task.taskId, type, details, {
                turn: turnNumber,
                extraSecrets: [params.upstream.apiKey],
              });
            },
          });
        }
      }

      if (gatewayStarted) {
        gatewayStarted = false;
        await gateway.stop(); // finish every settlement before closing the wall interval
      }
      if (this.store.project(task.taskId).awaitingRecoveryDecision) {
        // A disconnected daemon can prevent teardown of both containers. Keep
        // their IDs in the WAL for mandatory quiescence on the next takeover.
        try { sandbox?.stop(); }
        catch (err) {
          this.store.appendEvent(task.taskId, "container_stop_unconfirmed", {
            containerId: sandbox?.containerId, errorMessage: String(err),
          }, { turn: turnNumber, extraSecrets: [params.upstream.apiKey, gateway.getBridgeToken()] });
        }
        sandbox = undefined;
        if (this.store.project(task.taskId).activeContainers.size)
          this.store.append(task.taskId, { type: "TASK_PAUSED", reason: "unconfirmed_action" });
        else this.store.finishCancellation(task.taskId, "unconfirmed_action");
        turnSaved = true;
        return this.getStatus(task.taskId);
      }
      sandbox?.stop();
      sandbox = undefined;
      const endedAt = new Date().toISOString();
      const diffAfter = getWorkspaceDiff(task.workspacePath, task.workspaceBaseCommit);
      const digestAfter = computeWorkspaceDigest(task.workspacePath, task.workspaceBaseCommit);

      const request = this.store.cancellation(task.taskId);
      const concurrentlyAborted = request?.action === "abort";
      const effectiveStopReason: TurnStopReason = concurrentlyAborted ? "aborted" :
        request || params.abortSignal.aborted ? "paused_signal" : turnRes.stopReason;
      const turn: TurnRecord = {
        turnNumber,
        kind: params.kind,
        userPrompt: params.message,
        startedAt,
        endedAt,
        durationMs: Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)),
        stopReason: effectiveStopReason,
        ...(turnRes.errorCategory && !concurrentlyAborted ? { errorCategory: turnRes.errorCategory } : {}),
        agentTurns: turnRes.agentTurns,
        toolCalls: turnRes.toolCalls,
        toolErrors: turnRes.toolErrors,
        workspaceDigestBefore: digestBefore,
        workspaceDigestAfter: digestAfter,
        changedFiles: diffAfter.changedFiles,
        assistantSummary: turnRes.assistantSummary,
        protocolViolations: turnRes.protocolViolations,
        ...(concurrentlyAborted
          ? { errorMessage: "Task was aborted concurrently while turn was running." }
          : turnRes.errorMessage
            ? { errorMessage: turnRes.errorMessage }
            : {}),
      };
      const status = concurrentlyAborted ? "aborted" : effectiveStopReason === "completed" ? "awaiting_input" :
        isPausedStopReason(effectiveStopReason) ? "paused" : "failed";
      const piCheckpointOffset = effectiveStopReason === "completed" ? actions?.syncTurn() :
        isPausedStopReason(effectiveStopReason) && !this.store.project(task.taskId).awaitingRecoveryDecision
          ? actions?.syncTurn(true) : undefined;
      const persisted = this.store.append(task.taskId, { type: "TURN_ENDED", turn, status, piCheckpointOffset,
        activePid: params.verifyCmd?.trim() && automaticVerification?.workspaceDigest !== digestAfter &&
          status === "awaiting_input" ? process.pid : undefined });
      if (status === "aborted") fs.rmSync(path.join(this.store.getTaskDir(task.taskId), "tool-outputs"), { recursive: true, force: true });
      if (status === "paused" || status === "aborted") {
        this.store.finishCancellation(task.taskId, effectiveStopReason);
      }
      turnSaved = true;
      this.store.appendEvent(
        task.taskId,
        "turn_finished",
        {
          turnNumber,
          stopReason: effectiveStopReason,
          errorCategory: turnRes.errorCategory,
          status: persisted.status,
          agentTurns: turnRes.agentTurns,
          toolCalls: turnRes.toolCalls,
          changedFiles: diffAfter.changedFiles,
          digestAfter,
          protocolViolations: turnRes.protocolViolations,
        },
        { turn: turnNumber, extraSecrets: [params.upstream.apiKey] },
      );
    } finally {
      try { sandbox?.stop(); }
      finally { if (gatewayStarted) await gateway.stop(); }
      if (!turnSaved) this.store.append(task.taskId, { type: "TURN_ENDED", status: "failed" });
      if ((this.store.cancellation(task.taskId) || (!turnSaved && params.abortSignal.aborted)) &&
          !this.store.project(task.taskId).activeContainers.size)
        this.store.finishCancellation(task.taskId);
    }

    const updated = this.store.load(task.taskId);
    if (params.verifyCmd && params.verifyCmd.trim() && updated.status === "awaiting_input") {
      if (automaticVerification?.workspaceDigest === computeWorkspaceDigest(updated.workspacePath, updated.workspaceBaseCommit))
        return { task: updated, assessment: this.assessTask(updated), verification: automaticVerification };
      // Hold the exact same per-task lock seamlessly across turn -> --verify without self-locking or unlock gaps.
      return await this.verifyTaskInternal({
        taskId: task.taskId,
        command: params.verifyCmd.trim(),
        extraSecrets: [params.upstream.apiKey],
        deadlineMs,
        timeoutSec: params.verifyTimeoutSec,
        memoryMb: params.memoryMb,
        cpus: params.cpus,
        abortSignal: params.abortSignal,
      });
    }

    return {
      task: updated,
      assessment: this.assessTask(updated),
    };
  }

  public async verifyTask(input: VerifyTaskInput): Promise<TaskActionResult> {
    if (!input.command?.trim() && !input.targetId) throw new Error("Expected --target or --cmd.");
    if (!this.store.hasTaskData(input.taskId)) throw new Error(`Task "${input.taskId}" not found.`);
    return this.withExecution(input.taskId, "verify", input.abortSignal, (signal, lock) =>
      this.verifyTaskInternal({ ...input, sibling: undefined, abortSignal: signal }, lock.recoveredVerification));
  }

  private async verifyTaskInternal(input: InternalVerifyTaskInput, recovered?: VerificationRecord): Promise<TaskActionResult> {
    const task = this.assertExecutable(input.taskId);
    const targets = task.trustedManifest?.targets ?? [];
    const requested = input.command?.trim();
    const matches = targets.filter(t => input.targetId !== undefined ?
      t.targetId === input.targetId : targetCommand(t) === requested);
    const target = input.sibling ?? (matches.length === 1 ? matches[0] : undefined);
    if (input.sibling && (!task.dynamicDecision || task.policy !== "adaptive" ||
        targets.some(t => targetCommand(t) === targetCommand(input.sibling!)))) throw new Error("Invalid supplementary target.");
    if (input.targetId !== undefined && !target) throw new Error("Unknown trusted target.");
    const command = target ? targetCommand(target) : requested;
    if (!command || (requested !== undefined && command !== requested))
      throw new Error("Verification command does not match the selected target.");
    const targetId = target?.targetId ?? commandTargetId(command);
    const snapshotDigest = this.ensureWorkspaceConsistency(task, input.acceptExternalChanges);
    const requirementsDigest = computeRequirementsDigest(task.requirements);
    if (recovered && (recovered.specVersion ?? 1) === (task.specVersion ?? 1) && recovered.id === task.verifications.at(-1)?.id && recovered.command === command &&
        (!recovered.targetId || recovered.targetId === targetId) &&
        recovered.workspaceDigest === snapshotDigest && recovered.requirementsDigest === requirementsDigest)
      return { task, assessment: this.assessTask(task), verification: recovered };
    const verificationId = nextVerificationId(task.verifications);

    const projection = this.store.project(task.taskId);
    const nested = task.status === "running";
    const budgetMs = input.deadlineMs === undefined ? this.store.remainingBudget(task.taskId).remainingMs : 0;
    const startedAt = Date.now();
    const deadlineMs = input.deadlineMs ?? startedAt + budgetMs;
    const pauseForWall = (verification?: VerificationRecord) => {
      // A nested required check leaves TURN_ENDED and cancellation to its owner.
      if (!nested) this.store.finishCancellation(task.taskId, "paused_timeout");
      return { ...this.getStatus(task.taskId), verification };
    };
    if (startedAt >= deadlineMs) return pauseForWall();
    const seq = projection.lastActionSeq + 1;
    const key = actionKey("verify", [verificationId, targetId, command, snapshotDigest, requirementsDigest]);
    let executing = false;

    this.store.append(task.taskId, { type: "VERIFICATION_STARTED", pid: process.pid }, new Date(startedAt).toISOString());
    verifyDockerEnvironment(task.dockerImage, { deadlineMs: Math.min(deadlineMs, startedAt + 60_000) });
    const remainingMs = Math.ceil(deadlineMs - Date.now());
    if (remainingMs <= 0) return pauseForWall();
    const signal = AbortSignal.any([input.abortSignal, AbortSignal.timeout(remainingMs)]);
    const options: RunVerificationOptions = {
      dynamic: task.dynamicDecision === true && task.policy === "adaptive",
      supplementary: !!input.sibling,
      snapshotRoot: this.snapshotRoot(task.taskId),
      containers: this.containers(task.taskId),
      beforeCommand: () => {
        this.store.append(task.taskId, { type: "ACTION_INTENT", actionSeq: seq, actionKey: key,
          sideEffectClass: "external_cmd", toolName: "verify", specVersion: projection.specVersion, preWorkspaceDigest: snapshotDigest });
        executing = true;
      },
      taskId: task.taskId,
      workspacePath: task.workspacePath,
      workspaceBaseCommit: task.workspaceBaseCommit,
      workspaceDigest: snapshotDigest,
      requirementsDigest,
      image: task.dockerImage,
      containerWorkdir: task.containerWorkdir,
      command,
      timeoutSec: input.timeoutSec,
      memoryMb: input.memoryMb,
      cpus: input.cpus,
      verificationId,
      signal, deadlineMs, extraSecrets: input.extraSecrets,
      getInterruptedSignal: () => input.abortSignal.reason as VerificationInterruptSignal,
      onStarted: (info) => {
        this.store.appendEvent(task.taskId, "verification_started", {
          verificationId: info.verificationId,
          command,
          containerName: info.containerName,
          snapshotName: info.snapshotName,
          childPid: info.childPid ?? null,
        });
      },
    };
    let intentClosed = false, recoveryRecorded = false;
    const recover = (reason: string, code?: string, message?: string) => {
      if (intentClosed || recoveryRecorded) return;
      this.store.append(task.taskId, {
        type: "RECOVERY_REQUIRED", actionSeq: seq, actionKey: key, isError: true, unconfirmedReason: reason,
        ...(code && { errorCode: truncateSanitized(code, 100, input.extraSecrets) }),
        ...(message && { errorMessage: truncateSanitized(message, 600, input.extraSecrets) }),
      });
      recoveryRecorded = true;
    };
    let record: VerificationRecord, postDigest: string, confirmed: boolean, wallLimitReached: boolean;
    let failure = "VERIFY_TEARDOWN_FAILED";
    try {
      // A supplementary snapshot mismatch or launch failure itself requires
      // recovery, so cover the entire attempt with the host verification intent.
      if (input.sibling) {
        options.beforeCommand!();
        options.beforeCommand = undefined;
      }
      record = await runVerificationInSandbox(options);
      failure = "VERIFY_PERSIST_FAILED";
      wallLimitReached = Date.now() >= deadlineMs && !this.store.cancellation(task.taskId);
      if (wallLimitReached) {
        record.outcome = "timeout";
        record.timedOut = true;
        record.exitCode = 124;
        delete record.interrupted;
        delete record.interruptedSignal;
      }
      record.specVersion = task.specVersion ?? 1;
      record.workspaceTreeSha = snapshotDigest;
      record.targetId = targetId;
      record.targetKind = target?.kind ?? "behavioral_test";
      record.targetSource = target?.source ?? (task.trustedManifest ? "supplementary_agent_test" : "human_confirmed");
      postDigest = computeWorkspaceDigest(task.workspacePath, task.workspaceBaseCommit);
      if (options.dynamic) {
        record.postWorkspaceDigest = postDigest;
        record.streamComplete = record.streamComplete === true && !record.timedOut && !record.interrupted;
        if (record.outcome === "passed" && (!record.streamComplete || record.assertionErrorDetected))
          record.outcome = "failed";
      }
      if (input.sibling) {
        record.targetSource = "host_supplementary";
        record.checkDigest = checkDigest(command);
        record.checkOutcome = supplementaryOutcome(record);
        if (record.checkOutcome === "FAILED_ASSERTION") {
          record.failureSignature = actionKey("supplementary-failure", [projection.specVersion, record.checkDigest]);
        }
        if (record.checkOutcome !== "PASSED" && record.outcome === "passed") record.outcome = "failed";
      }
      confirmed = input.sibling ? executing && record.checkOutcome !== "RECOVERY_REQUIRED" : executing && !record.timedOut && !record.interrupted && record.exitCode !== 124;
      // Only a task deadline after confirmed disposal of the isolated snapshot
      // can close this intent. A crash or failed teardown still needs recovery.
      if (input.sibling && !confirmed) {
        recover("SUPPLEMENTARY_UNCONFIRMED");
      } else if (!input.sibling && executing && wallLimitReached) {
        this.store.append(task.taskId, { type: "ACTION_ABORTED", actionSeq: seq, actionKey: key, reason: "paused_timeout" });
        intentClosed = true;
      } else if (confirmed) {
        const dir = this.store.getTaskDir(task.taskId);
        const resultRef = `action-results/${seq}.json`;
        fs.mkdirSync(path.join(dir, "action-results"), { recursive: true, mode: 0o700 });
        atomicWrite(path.join(dir, resultRef), JSON.stringify(sanitizeUnknown(record)));
        // Verification executed on a disposable snapshot. Never adopt edits to the delivery tree.
        this.store.append(task.taskId, { type: "ACTION_COMMITTED", actionSeq: seq, actionKey: key,
          postWorkspaceDigest: postDigest, resultRef, piCheckpointOffset: projection.lastPiCheckpointOffset });
        intentClosed = true;
      } else if (executing) {
        if (record.interrupted) recover("VERIFY_INTERRUPTED", record.interruptedSignal ?? "VERIFY_INTERRUPTED");
        else recover("VERIFY_TIMEOUT", "VERIFY_TIMEOUT");
      }
    } catch (err) {
      // append can throw publishing a view after the WAL entry is already durable.
      if (!intentClosed && !recoveryRecorded) {
        try {
          const state = this.store.project(task.taskId);
          if (state.pendingIntent?.actionSeq === seq && state.pendingIntent.actionKey === key &&
              !state.events.some(e => e.type === "recovery_required" && e.details.actionSeq === seq))
            recover(failure, err instanceof WorkspaceGuardError ? err.code : undefined, String(err));
        } catch { /* Preserve the primary exception. The open intent itself still blocks takeover. */ }
      }
      throw err;
    }
    this.store.append(task.taskId, { type: "VERIFICATION_RECORDED", actionSeq: confirmed ? seq : undefined, record });
    this.store.appendEvent(task.taskId, "verification_recorded", {
      verificationId: record.id,
      targetId, targetKind: record.targetKind, targetSource: record.targetSource,
      specVersion: record.specVersion, workspaceTreeSha: snapshotDigest,
      command: record.command,
      outcome: record.outcome,
      verificationKind: record.verificationKind,
      exitCode: record.exitCode,
      timedOut: record.timedOut,
      interrupted: Boolean(record.interrupted),
      ...(record.interruptedSignal ? { interruptedSignal: record.interruptedSignal } : {}),
      zeroTestsDetected: record.zeroTestsDetected,
      workspaceDigest: record.workspaceDigest,
      ...(record.snapshotMismatch
        ? { snapshotMismatch: true, expectedWorkspaceDigest: record.expectedWorkspaceDigest }
        : {}),
      requirementsDigest: record.requirementsDigest,
      postVerifyWorkspaceDigest: postDigest,
      candidateChangedDuringVerify: postDigest !== snapshotDigest,
    });

    if (wallLimitReached) return pauseForWall(record);
    if ((!input.sibling && record.interrupted) || this.store.cancellation(task.taskId)) this.store.finishCancellation(task.taskId, "verification_signal");
    return { ...this.getStatus(task.taskId), verification: record };
  }

  private releaseExecution(lock: TaskLockHandle): boolean {
    return this.store.releaseTaskLock(lock, () => {
      if (this.store.hasTaskData(lock.taskId) && this.store.project(lock.taskId).task.activePid === process.pid)
        this.store.append(lock.taskId, { type: "TURN_ENDED", status: "failed" });
    });
  }

  private cancel(taskId: string, action: "pause" | "abort"): TaskActionResult {
    if (!this.store.hasTaskData(taskId)) throw new Error(`Task "${taskId}" not found.`);
    const receipt = this.store.requestCancellation(taskId, action);
    if (receipt === "pending")
      throw new WorkspaceGuardError("CANCEL_PENDING",
        `The ${action} request for task "${taskId}" is pending confirmation. Check hargent status ${taskId}.`);
    if (receipt === "already_aborted" && action === "pause")
      throw new WorkspaceGuardError("TASK_ABORTED", `Task "${taskId}" is already aborted.`);
    if (action === "abort") fs.rmSync(path.join(this.store.getTaskDir(taskId), "tool-outputs"), { recursive: true, force: true });
    return this.getStatus(taskId);
  }

  public pauseTask(taskId: string): TaskActionResult { return this.cancel(taskId, "pause"); }
  public abortTask(taskId: string): TaskActionResult { return this.cancel(taskId, "abort"); }

  public listTasks(): Array<{ task: TaskRecord; assessment: DeliveryAssessment }> {
    return this.store.list().map((task) => ({
      task,
      assessment: this.assessTask(task),
    }));
  }

  public getStatus(taskId: string): TaskActionResult {
    const task = this.store.load(taskId);
    return {
      task,
      assessment: this.assessTask(task),
    };
  }

  public getDiff(taskId: string): {
    task: TaskRecord;
    assessment: DeliveryAssessment;
    patch: string;
    stat: string;
    changedFiles: string[];
  } {
    const task = this.store.load(taskId);
    const diff = getWorkspaceDiff(task.workspacePath, task.workspaceBaseCommit);
    return {
      task,
      assessment: this.assessTask(task),
      patch: diff.patch,
      stat: diff.stat,
      changedFiles: diff.changedFiles,
    };
  }

  public signoff(taskId: string, clauseId: string, signedBy = "human"): TaskActionResult {
    if (!this.store.hasTaskData(taskId)) throw new Error("Unknown task.");
    if (!signedBy.trim() || redactSecrets(signedBy) !== signedBy) throw new Error("Invalid signer.");
    const lock = this.acquireTaskWriteLock(taskId, "signoff");
    try {
      const task = this.assertExecutable(taskId);
      const workspaceTreeSha = this.ensureWorkspaceConsistency(task);
      const assessment = this.assessTask(task);
      if (workspaceTreeSha !== assessment.currentWorkspaceDigest ||
          !assessment.releaseGate.pendingHumanSignoffClauses.includes(clauseId))
        throw new Error("Expected a pending human sign-off clause on the current workspace.");
      const signedAt = new Date().toISOString();
      const updated = this.store.append(taskId, { type: "HUMAN_SIGNOFF_RECORDED", clauseId,
        specVersion: task.specVersion ?? 1, workspaceTreeSha, signedBy: signedBy.trim(), signedAt }, signedAt);
      return { task: updated, assessment: this.assessTask(updated) };
    } finally { this.store.releaseTaskLock(lock); }
  }

  public exportFaultFixture(taskId: string, outPath?: string) {
    const task = this.store.load(taskId);
    const { assessment, diff } = this.inspectWorkspace(task);
    const input = buildReleaseGateInput(task, assessment.currentWorkspaceDigest, assessment.hasDiff, diff.patch);
    const { entries } = readLogPrefix(this.store.getLogPath(taskId));
    const fixture = buildFaultFixture({
      baseCommit: task.source.baseCommit, entries, verificationIds: task.verifications.map(v => v.id),
      input: fs.existsSync(task.workspacePath) ? input : undefined,
    });
    if (outPath) writeExport(outPath, JSON.stringify(fixture, null, 2) + "\n", path.dirname(this.store.getTaskDir(taskId)));
    return fixture;
  }

  public exportPatch(
    taskId: string,
    options: { outPath: string; allowUnready?: boolean },
  ): {
    task: TaskRecord;
    assessment: DeliveryAssessment;
    deliveryStatus: "READY_FOR_REVIEW" | "DRAFT_UNVERIFIED";
    outPath: string;
    bytes: number;
    changedFiles: string[];
  } {
    if (!this.store.hasTaskData(taskId)) throw new Error(`Task "${taskId}" not found.`);
    const lock = this.acquireTaskWriteLock(taskId, "export");
    try {
      const { task, pendingIntent } = this.store.project(taskId);
      if (task.status === "awaiting_recovery_decision") {
        // An external command can leave a complete, previously committed tree. Never
        // export a partial write or adopt a changed baseline while recovery is pending.
        if (!options.allowUnready || pendingIntent?.sideEffectClass !== "external_cmd") this.assertExecutable(taskId);
        this.ensureWorkspaceConsistency(task);
      }
      const { assessment, diff } = this.inspectWorkspace(task);
      const deliveryStatus = !options.allowUnready && assessment.releaseGate.allowed ? "READY_FOR_REVIEW" : "DRAFT_UNVERIFIED";
      if (!assessment.releaseGate.allowed && !options.allowUnready) {
        throw new WorkspaceGuardError(
          "NOT_READY_FOR_REVIEW",
          `Refusing to export patch for "${taskId}" as review-ready because reviewReadiness="${assessment.reviewReadiness}" (executionState="${assessment.executionState}", verificationState="${assessment.verificationState}").\n` +
            `Reasons:\n${assessment.reasons.map((r) => `  - ${r}`).join("\n")}\n` +
            `Run "hargent verify ${taskId} --cmd <test-cmd>" first, or pass --allow-unready to export a draft patch explicitly.`,
        );
      }

      if (computeWorkspaceDigest(task.workspacePath, task.workspaceBaseCommit) !== assessment.currentWorkspaceDigest)
        throw new WorkspaceGuardError("WORKSPACE_DIVERGED", "Workspace changed during export.");
      const outPath = writeExport(options.outPath, diff.patch, path.dirname(this.store.getTaskDir(taskId)));
      const exported = { outPath, bytes: Buffer.byteLength(diff.patch), changedFiles: diff.changedFiles };
      this.store.appendEvent(taskId, "patch_exported", {
        outPath: path.basename(exported.outPath),
        bytes: exported.bytes,
        changedFiles: exported.changedFiles,
        reviewReadiness: assessment.reviewReadiness,
        deliveryStatus,
        allowUnready: Boolean(options.allowUnready),
      });

      return {
        task,
        assessment,
        deliveryStatus,
        ...exported,
      };
    } finally { this.store.releaseTaskLock(lock); }
  }

  public exportSanitizedLog(taskId: string, outPath?: string): {
    log: Record<string, unknown>;
    outPath?: string;
  } {
    const task = this.store.load(taskId);
    const assessment = this.assessTask(task);
    const deepRedactStrings = (value: unknown): unknown => {
      if (typeof value === "string") return redactSecrets(value);
      if (Array.isArray(value)) return value.map((item) => deepRedactStrings(item));
      if (value && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          out[k] = deepRedactStrings(v);
        }
        return out;
      }
      return value;
    };
    const log = deepRedactStrings({
      ...this.store.buildMinimalSanitizedExport(task),
      assessment,
    }) as Record<string, unknown>;
    if (outPath) {
      const resolved = writeExport(outPath, JSON.stringify(log, null, 2) + "\n", path.dirname(this.store.getTaskDir(taskId)));
      return { log, outPath: resolved };
    }
    return { log };
  }
}
