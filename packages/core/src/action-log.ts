import { usdToNano } from "./budget-preflight.js";
import { advanceProgress, armFinalization, emptyProgress, type Progress, type ProgressTurn } from "./working-set-progress.js";
import type { CompletionPreview, Finalization, SupplementaryOutcome } from "./types.js";
import type { Decision } from "./decision-engine.js";
import { sanitizeUnknown, truncateSanitized } from "./sanitize.js";
import type { HumanSignoff } from "./release-gate.js";
import type { WriteAuthorizationGrant } from "./write-authorization.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { computeRequirementsDigest } from "./verification.js";
import type { SanitizedTaskEvent, TaskRecord, TaskRequirement, TurnRecord, VerificationRecord } from "./types.js";

export type RecoveryDecision = "accept_current" | "rollback_pre_intent";
export interface PreImageRef { manifest: string; preImageSha256: string }
export interface ActionIntent {
  type: "ACTION_INTENT";
  actionSeq: number;
  actionKey: string;
  sideEffectClass: "workspace_write" | "external_cmd" | "read_only";
  preImageRef?: PreImageRef;
  grantId?: string;
  preWorkspaceDigest: string;
  turnNumber?: number;
  /** PR 1 actions used the requirements digest. */
  specVersion?: number | string;
  logicalStepIndex?: number;
  toolCallId?: string;
  toolName: string;
}
export interface ActionDiagnostics {
  isError: boolean;
  exitCode?: number | null;
  timedOut?: boolean;
  aborted?: boolean;
  isolatedCopy?: boolean;
  containerStopConfirmed?: boolean;
  snapshotCleaned?: boolean;
  cleanupError?: string;
  errorCode?: string;
  errorMessage?: string;
  unconfirmedReason?: string;
}
export interface ActionCommit {
  /** Host verdict on the complete, isolated bash result, recorded atomically with the commit. */
  preservesVerification?: boolean;
  diagnostics?: ActionDiagnostics;
  type: "ACTION_COMMITTED";
  actionSeq: number;
  actionKey: string;
  postWorkspaceDigest: string;
  resultRef: string;
  /** Byte position at which Pi can first append this tool result. */
  piCheckpointOffset: number;
}
export interface ReplayStep {
  intent: ActionIntent;
  postWorkspaceDigest: string;
  piCheckpointOffset: number;
  resultRef?: string;
}
interface DecisionRecord {
  type: "RECOVERY_DECISION_RECORDED";
  actionSeq: number;
  decision: RecoveryDecision;
  idempotencyKey: string;
  workspaceDigest: string;
}

export type SpecMutation =
  | ({ type: "EXTERNAL_CHANGE_ADOPTED" } & NonNullable<TaskRecord["lastAdoptedExternalChange"]>)
  | { type: "REQUIREMENT_ADDED"; requirement: TaskRequirement; readOnlyTurn?: boolean }
  | { type: "REQUIREMENT_SUPERSEDED"; requirementId: string };

export interface RequestReservation {
  reserveUpperBoundUsd?: number;
  requestBytes?: number;
  effectiveMaxOutputTokens?: number;
  consumeFinalization?: Pick<Finalization, "specVersion" | "workspaceTreeSha">;
  attemptIndex?: number;
  originRequestId?: string;
  requestId: string;
  requestSeq: number;
  reservedAt: string;
  wallElapsedSec: number;
}
export interface RequestSettlement {
  budgetOutcome?: "settled" | "zero_charge" | "pending_conservative";
  actualCostUsd?: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
  outputTokens?: number;
  requestId: string;
  requestSeq: number;
  settledAt: string;
  durationMs: number;
  httpStatus?: number;
}
export type LocalCap = "paused_budget_limit" | "paused_request_limit" | "paused_timeout";
export type RecordedDecision = Omit<Decision, "actualExecutedAction"> & {
  completionPreview?: CompletionPreview;
  targetSource?: "host_supplementary" | "host_required";
  checkOutcome?: SupplementaryOutcome;
  reasonCode?: string;
  failureSignature?: string;
  checkPassed?: boolean;
  checkDigest?: string;
  actualExecutedAction: Decision["actualExecutedAction"] | "AWAIT_TURN_END" | "REQUIRE_EXPLICIT_VERIFY"
    | "AWAIT_USER" | "PAUSED" | "EXPAND_VERIFY_PROMPTED" | "EXPAND_VERIFY_SKIPPED";
};

interface ExplicitRead { workspaceDigest: string; fileDigest: string }

export type DomainEvent =
  | { type: "TASK_CREATED"; task: TaskRecord; legacyEvents?: SanitizedTaskEvent[] }
  | { type: "CHECKPOINT_RESTORED"; taskId: string; workspacePath: string; piSessionFile: string;
      workspaceRoot: NonNullable<TaskRecord["workspaceRoot"]>; policy: NonNullable<TaskRecord["policy"]>;
      piCheckpointOffset: number }
  | { type: "TASK_PAUSED"; reason: string }
  | { type: "TASK_ABORTED"; reason: string }
  | SpecMutation // PR 1 records
  | { type: "AUTH_GRANTED"; grant: WriteAuthorizationGrant; explicitRead?: ExplicitRead }
  | { type: "AUTH_REVOKED"; mutation: SpecMutation; specVersion: number }
  | { type: "AUTH_GRANTED"; authorizationId: string; scope: string }
  | { type: "AUTH_REVOKED"; authorizationId: string }
  | { type: "CONTAINER_RESERVED"; containerName: string }
  | { type: "CONTAINER_STARTED"; containerId: string; reservedName?: string }
  | { type: "CONTAINER_STOPPED"; containerId: string; reason: string; quiesced: true }
  // The initial WAL format only carried requestId.
  | ({ type: "REQUEST_RESERVED"; requestId: string } & Partial<RequestReservation>)
  | ({ type: "REQUEST_SETTLED"; requestId: string } & Partial<RequestSettlement>)
  | { type: "PROGRESS_RECORDED"; specVersion: number; workspaceTreeSha: string; facts: ProgressTurn }
  | ({ type: "DECISION_RECORDED"; turn: number } & RecordedDecision)
  | { type: "FINALIZE_ONLY_CONSUMED"; specVersion: number; workspaceTreeSha: string }
  | { type: "TURN_STARTED"; policy?: TaskRecord["policy"]; resume?: boolean; hostEnforcement?: "enforced"; readOnlyTurn?: boolean; pid: number; upstreamMode: TaskRecord["upstreamMode"] }
  | ActionIntent
  | ActionCommit
  | { type: "PI_CHECKPOINT_ALIGNED"; resultRef: string; piCheckpointOffset: number }
  | { type: "REPLAY_CLOSED"; actionSeq: number }
  | { type: "ACTION_ABORTED"; actionSeq: number; actionKey: string; reason: string }
  | ({ type: "HUMAN_SIGNOFF_RECORDED" } & HumanSignoff)
  | { type: "VERIFICATION_STARTED"; pid: number }
  | { type: "VERIFICATION_RECORDED"; actionSeq?: number; record: VerificationRecord }
  | { type: "RECOVERY_REQUIRED"; actionSeq: number }
  | ({ type: "RECOVERY_REQUIRED"; actionSeq: number; actionKey: string } & ActionDiagnostics)
  | DecisionRecord
  | { type: "TURN_ENDED"; turn?: TurnRecord; status: TaskRecord["status"]; activePid?: number; piCheckpointOffset?: number }
  | { type: "TELEMETRY"; event: SanitizedTaskEvent };

export type LogEntry = DomainEvent & { timestamp: string };

export function projectTaskState(entries: readonly LogEntry[]) {
  const first = entries[0];
  if (first?.type !== "TASK_CREATED") throw new Error("Missing TASK_CREATED in action log.");
  const task = structuredClone(first.task);
  const events = [...(first.legacyEvents ?? [])];
  const activeContainers = new Set<string>();
  const authorizations = new Map<string, WriteAuthorizationGrant>();
  task.specVersion ??= 1;
  const reservedRequests = new Set<string>();
  const expandPromptedTrees = new Map<string, RecordedDecision>();
  const expandedTrees = new Set<string>();
  const explicitReads = new Map<string, ExplicitRead>();
  const progressByTree = new Map<string, Progress>();
  const hostSupplementaryCheckedTrees = new Set<string>();
  const supplementaryRepairRoundsBySignature = new Map<string, number>();
  let lastDecision: RecordedDecision | undefined;
  let requestAttemptId: string | undefined;
  let attemptIndex: number | undefined, originRequestId: string | undefined;
  // Use WAL positions, including receipts without a legacy action sequence.
  // A recovered verification is ordered by its original commit, not its recovery time.
  let position = 0, invalidatedThrough = -1;
  const verificationCommits = new Map<number, number>();
  const writeTools = new Set(["write", "edit", "authorized_write", "authorized_edit", "authorized_delete"]);
  const seenCalls = new Set<string>();
  let activeTool: { callId: unknown; tool: unknown; pre: unknown; code: unknown; start: number;
    turn?: number; agentTurn: unknown; intent?: boolean; safeBash?: boolean } | undefined;
  // Unlike exploration history, this is a single continuous green interval.
  // Changing away and back to the same bytes must not revive an earlier R4.
  let finalization: Finalization | undefined;
  function invalidate(at: number) {
    invalidatedThrough = Math.max(invalidatedThrough, at);
    finalization = undefined;
  }
  const failedExpansionTrees = new Map<string, Set<string>>();
  let reservedRequestsCount = 0, lastDecisionSeq = 0, repairRounds = 0;
  let exploredFailureTree: string | undefined;
  let exploredRound = 0;
  let consumedWallMs = task.turns.reduce((sum, turn) => sum + turn.durationMs, 0);
  let wallStart: number | undefined;
  let inTurn = false;
  let elapsed = 0, durations = 0;
  const pending = new Map<string, { seq?: number; at: number }>();
  // Wall intervals end on pause or takeover. Cost liability survives until
  // the matching settlement, even when it arrives in a later interval.
  const unsettledCosts = new Map<string, { seq?: number; reserveNano: number }>();
  let settledCostNano = 0;
  function consume(scope: NonNullable<RequestReservation["consumeFinalization"]>) {
    if (!finalization?.finalizeOnlyArmedOnTree || finalization.consumed ||
        finalization.specVersion !== scope.specVersion || finalization.workspaceTreeSha !== scope.workspaceTreeSha)
      throw new Error("Invalid finalization scope.");
    finalization.finalizeOnlyArmedOnTree = false;
    finalization.consumed = true;
  }
  // A turn and its nested checks share one interval. A separate verify opens
  // its own interval. Summed, serialized operations are a lower bound on both.
  // TASK_PAUSED on lock takeover includes the unknown interval through recovery.
  function closeWall() {
    consumedWallMs += Math.max(elapsed, durations + pending.size);
    durations = elapsed = 0;
    wallStart = undefined;
    inTurn = false;
    pending.clear();
  }
  const committedByActionKey = new Map<string, ActionCommit & { intent: ActionIntent }>();
  const recoveryDecisionsBySeq = new Map<number, DecisionRecord>();
  const unrecordedVerifications = new Map<number, ActionCommit>();
  const verificationOrder = new Map<VerificationRecord, number>();
  let replayStep: ReplayStep | undefined;
  // Accepted external effects have no known result. Keep a refusal (never
  // cached evidence) until the user advances the turn or specification.
  const acceptedCommands: ActionIntent[] = [];
  let lastPiCheckpointOffset = 0;
  let lastCommittedWorkspaceDigest = task.lastKnownWorkspaceFingerprint;
  let pendingIntent: ActionIntent | undefined;
  let recoverySeq: number | undefined;
  let lastActionSeq = 0;
  let terminal = task.status === "aborted";
  let pausedVerification = false;
  let isolatedShell = false;
  for (const record of entries) {
    position++;
    task.updatedAt = record.timestamp;
    const time = Date.parse(record.timestamp);
    if (wallStart !== undefined) elapsed = Math.max(elapsed, time - wallStart);
    // A single newline is the durable boundary for revocation AND its cause.
    // Replay legacy mutations conservatively with the same invalidation.
    const entry = record.type === "AUTH_REVOKED" && "mutation" in record ? record.mutation : record;
    if (entry.type === "REQUIREMENT_ADDED" || entry.type === "REQUIREMENT_SUPERSEDED" ||
        entry.type === "EXTERNAL_CHANGE_ADOPTED") {
      task.specVersion++;
      explicitReads.clear();
      progressByTree.clear();
      finalization = undefined;
      hostSupplementaryCheckedTrees.clear();
      supplementaryRepairRoundsBySignature.clear();
      lastDecision = undefined;
      repairRounds = 0;
      exploredFailureTree = undefined;
      expandPromptedTrees.clear();
      expandedTrees.clear();
      if (entry.type === "EXTERNAL_CHANGE_ADOPTED") failedExpansionTrees.clear();
      if ("specVersion" in record && record.specVersion !== task.specVersion) throw new Error("Invalid spec version.");
      authorizations.clear();
      acceptedCommands.length = 0;
      replayStep = undefined;
    }
    switch (entry.type) {
      case "TASK_CREATED":
        if (entry !== first) throw new Error("Duplicate TASK_CREATED.");
        break;
      case "CHECKPOINT_RESTORED": {
        if (recoverySeq !== undefined || activeContainers.size || task.activePid || wallStart !== undefined ||
            task.status === "running" || unrecordedVerifications.size ||
            !Number.isSafeInteger(entry.piCheckpointOffset) || entry.piCheckpointOffset < 0 ||
            entry.piCheckpointOffset > lastPiCheckpointOffset) throw new Error("Invalid checkpoint boundary.");
        explicitReads.clear();
        progressByTree.clear();
        lastDecision = undefined;
        const { taskId, workspacePath, piSessionFile, workspaceRoot, policy } = entry;
        Object.assign(task, { taskId, workspacePath, piSessionFile, workspaceRoot, policy, detachedSource: true });
        if (policy !== "adaptive") finalization = undefined;
        lastPiCheckpointOffset = entry.piCheckpointOffset;
        for (const [id, grant] of authorizations) {
          if (task.readOnlyTurn) authorizations.delete(id);
          else authorizations.set(id, { ...grant, taskId });
        }
        break;
      }
      case "TASK_PAUSED":
        closeWall();
        pausedVerification = entry.reason === "verification_signal" &&
          (task.status === "awaiting_input" || pausedVerification);
        task.status = "paused";
        task.pauseReason = entry.reason;
        delete task.activePid;
        break;
      case "TASK_ABORTED":
        closeWall();
        terminal = true;
        break;
      case "EXTERNAL_CHANGE_ADOPTED": {
        const { adoptedAt, previousDigest, adoptedDigest } = entry;
        task.lastAdoptedExternalChange = { adoptedAt, previousDigest, adoptedDigest };
        task.notes.push(`Adopted external workspace changes at ${adoptedAt} (digest ${adoptedDigest.slice(0, 12)}). Prior verifications are stale until re-run.`);
        replayStep = undefined;
        lastCommittedWorkspaceDigest = adoptedDigest;
        break;
      }
      case "REQUIREMENT_ADDED":
        replayStep = undefined;
        task.readOnlyTurn = entry.readOnlyTurn;
        task.requirements.push({ ...entry.requirement });
        break;
      case "REQUIREMENT_SUPERSEDED": {
        const req = task.requirements.find(r => r.id === entry.requirementId);
        if (!req) throw new Error("Unknown requirement.");
        replayStep = undefined;
        req.status = "superseded";
        break;
      }
      case "AUTH_GRANTED":
        // String-only legacy scopes cannot authorize a write.
        if ("grant" in entry) {
          const grant = entry.grant;
          if (grant.taskId !== task.taskId || grant.specVersion !== task.specVersion ||
              grant.baseTreeSha !== (task.lastAdoptedExternalChange?.adoptedDigest ?? task.workspaceBaseCommit) ||
              grant.readOnlyTurn !== false || task.readOnlyTurn)
            throw new Error("Invalid write grant context.");
          authorizations.set(grant.grantId, grant);
          if (entry.explicitRead) explicitReads.set(grant.grantId, entry.explicitRead);
        }
        break;
      case "AUTH_REVOKED":
        explicitReads.delete(entry.authorizationId);
        authorizations.delete(entry.authorizationId);
        break;
      case "REQUEST_RESERVED":
        reservedRequestsCount++;
        if (entry.requestSeq !== undefined && entry.requestSeq !== reservedRequestsCount)
          throw new Error("Invalid request sequence.");
        requestAttemptId = entry.requestId;
        attemptIndex = entry.attemptIndex;
        originRequestId = entry.originRequestId;
        if (entry.consumeFinalization) consume(entry.consumeFinalization);
        if (unsettledCosts.has(entry.requestId)) throw new Error("Duplicate pending request.");
        unsettledCosts.set(entry.requestId, { seq: entry.requestSeq, reserveNano: usdToNano(entry.reserveUpperBoundUsd ?? 0) });
        reservedRequests.add(entry.requestId);
        pending.set(entry.requestId, { seq: entry.requestSeq, at: time });
        elapsed = Math.max(elapsed, Math.ceil((entry.wallElapsedSec ?? 0) * 1000) + 1);
        break;
      case "REQUEST_SETTLED": {
        const cost = unsettledCosts.get(entry.requestId);
        if (!cost || cost.seq !== entry.requestSeq) break;
        unsettledCosts.delete(entry.requestId);
        reservedRequests.delete(entry.requestId);
        const actual = entry.actualCostUsd;
        settledCostNano += entry.budgetOutcome === "zero_charge" ? 0 :
          entry.budgetOutcome === "settled" && actual !== undefined && Number.isFinite(actual) && actual >= 0
            ? usdToNano(actual) : cost.reserveNano;
        const reservation = pending.get(entry.requestId);
        if (!reservation || reservation.seq !== entry.requestSeq) break;
        pending.delete(entry.requestId);
        durations += Math.max(1, entry.durationMs ?? time - reservation.at);
        break;
      }
      case "FINALIZE_ONLY_CONSUMED":
        consume(entry);
        break;
      case "PROGRESS_RECORDED": {
        if (entry.specVersion !== task.specVersion) throw new Error("Progress scope mismatch.");
        const tree = entry.workspaceTreeSha;
        if (entry.facts.tools.some(t => t.treeChanged)) finalization = undefined;
        progressByTree.set(tree, advanceProgress(progressByTree.get(tree) ?? emptyProgress(), entry.facts));
        break;
      }
      case "DECISION_RECORDED": {
        const { type, turn, timestamp, ...decision } = entry;
        const tree = decision.stateVector.workspaceTreeSha;
        lastDecision = decision;
        if (finalization && (tree !== finalization.workspaceTreeSha || !decision.stateVector.allRequiredTargetsGreen ||
            decision.stateVector.evidenceIntegrity !== "passed")) finalization = undefined;
        if (task.dynamicDecision && task.policy === "adaptive" && decision.policy === "adaptive" &&
            decision.stateVector.weightsVersion === "v2" && decision.stateVector.specVersion === task.specVersion &&
            decision.route === "R4" && decision.chosenAction === "FINISH_OR_HANDOFF" &&
            decision.stateVector.allRequiredTargetsGreen && decision.stateVector.evidenceIntegrity === "passed" &&
            hostSupplementaryCheckedTrees.has(tree) && (decision.completionPreview === "COMPLETE_DELIVER" ||
              decision.completionPreview === "HANDOFF_FOR_HUMAN_SIGNOFF")) {
          finalization = { specVersion: task.specVersion, workspaceTreeSha: tree,
            priorDeliverableR4OnTree: decision.completionPreview,
            finalizeOnlyArmedOnTree: finalization?.finalizeOnlyArmedOnTree ?? false,
            consumed: finalization?.consumed ?? false };
        }
        if (decision.targetSource === "host_supplementary" && decision.checkOutcome?.startsWith("SKIPPED_"))
          hostSupplementaryCheckedTrees.add(tree);
        if (decision.actualExecutedAction === "BOUNDED_REPAIR" && decision.failureSignature) {
          const signature = decision.failureSignature;
          supplementaryRepairRoundsBySignature.set(signature, (supplementaryRepairRoundsBySignature.get(signature) ?? 0) + 1);
        }
        if (decision.actualExecutedAction === "EXPAND_VERIFY_PROMPTED") expandPromptedTrees.set(tree, decision);
        if (decision.actualExecutedAction === "EXPAND_VERIFY") {
          const failures = failedExpansionTrees.get(tree) ?? new Set<string>();
          if (decision.checkPassed === false) {
            // A legacy failure has no provable command identity. Require a new tree.
            failures.add(decision.checkDigest ?? "unknown");
            failedExpansionTrees.set(tree, failures);
            expandedTrees.delete(tree);
          } else if (decision.checkPassed === true) {
            if (decision.checkDigest) failures.delete(decision.checkDigest);
            if (!failures.size) {
              failedExpansionTrees.delete(tree);
              if (expandPromptedTrees.has(tree)) expandedTrees.add(tree);
            }
          }
        }
        // Keep the one investigation per failing tree across turns. Charge a
        // repair on the next prompt or changed-tree recheck, never on reads.
        if (decision.route === "R3" && decision.actualExecutedAction === "EXPLORE_TARGETED") {
          exploredFailureTree = tree;
          exploredRound = repairRounds;
        }
        if (decision.actualExecutedAction === "BOUNDED_REPAIR" && !decision.failureSignature) repairRounds++;
        if (decision.actualExecutedAction === "RUN_REQUIRED_VERIFY" && exploredFailureTree && exploredFailureTree !== tree) {
          // A repair prompt following the investigation already charged this round.
          repairRounds = Math.max(repairRounds, exploredRound + 1);
          exploredFailureTree = undefined;
        }
        if (decision.stateVector.allRequiredTargetsGreen && decision.stateVector.evidenceIntegrity === "passed") {
          repairRounds = 0;
          exploredFailureTree = undefined;
        }
        if (decision.decisionSeq !== ++lastDecisionSeq) throw new Error("Invalid decision sequence.");
        events.push({ timestamp, turn, type: "decision_recorded",
          details: sanitizeUnknown(decision) as Record<string, unknown> });
        break;
      }
      case "CONTAINER_RESERVED": activeContainers.add(entry.containerName); break;
      case "CONTAINER_STARTED":
        if (entry.reservedName && !activeContainers.delete(entry.reservedName)) throw new Error("Missing container reservation.");
        activeContainers.add(entry.containerId);
        break;
      case "CONTAINER_STOPPED": activeContainers.delete(entry.containerId); break;
      case "TURN_STARTED":
        if (entry.policy) task.policy = entry.policy;
        if (task.policy !== "adaptive") finalization = undefined;
        closeWall();
        wallStart = time;
        inTurn = true;
        isolatedShell = entry.hostEnforcement === "enforced";
        task.readOnlyTurn = entry.readOnlyTurn ?? task.readOnlyTurn;
        if (!entry.resume) {
          replayStep = undefined;
          acceptedCommands.length = 0;
        }
        task.activePid = entry.pid;
        task.upstreamMode = entry.upstreamMode;
        task.status = "running";
        delete task.pauseReason;
        pausedVerification = false;
        break;
      case "ACTION_INTENT":
      case "RECOVERY_REQUIRED":
        if (entry.type === "RECOVERY_REQUIRED") {
          finalization = undefined;
          const details: Record<string, unknown> = { actionSeq: entry.actionSeq };
          // sanitizeUnknown applies truncateSanitized(..., 600) to each string.
          const fields = ["unconfirmedReason", "errorCode", "errorMessage", "containerStopConfirmed", "snapshotCleaned", "cleanupError"];
          for (const [field, value] of Object.entries(entry)) if (fields.includes(field)) details[field] = value;
          events.push({ type: "recovery_required", timestamp: record.timestamp, turn: task.turns.length + Number(inTurn),
            details: sanitizeUnknown(details) as Record<string, unknown> });
        }
        // A keyed failure annotates an existing intent. A legacy unkeyed marker
        // after WAL truncation still opens its own strictly increasing sequence.
        if (entry.type === "RECOVERY_REQUIRED" && "actionKey" in entry) {
          if (!pendingIntent || pendingIntent.actionSeq !== entry.actionSeq || pendingIntent.actionKey !== entry.actionKey)
            throw new Error("Unmatched recovery diagnostics.");
          break;
        }
        if (recoverySeq !== undefined || !Number.isSafeInteger(entry.actionSeq) || entry.actionSeq <= lastActionSeq)
          throw new Error("Invalid or overlapping action sequence.");
        lastActionSeq = recoverySeq = entry.actionSeq;
        replayStep = undefined;
        if (entry.type === "ACTION_INTENT") {
          if (activeTool) activeTool.intent = true;
          if (entry.toolCallId) seenCalls.add(entry.toolCallId.trim());
          // Older WALs have no explicit scope. Reconstruct it at the intent, never at retry.
          pendingIntent = { turnNumber: task.turns.length + 1, specVersion: computeRequirementsDigest(task.requirements),
            ...entry };
        }
        break;
      case "ACTION_ABORTED":
      case "ACTION_COMMITTED":
        if (!pendingIntent || pendingIntent.actionSeq !== entry.actionSeq || pendingIntent.actionKey !== entry.actionKey)
          throw new Error("Unmatched action completion.");
        if (entry.type === "ACTION_COMMITTED") {
          // Byte-identical reverts cannot undo earlier write commits.
          if (activeTool && pendingIntent.toolName === "bash" && pendingIntent.toolCallId === activeTool.callId)
            activeTool.safeBash = entry.preservesVerification;
          if (task.dynamicDecision && task.policy === "adaptive" &&
              (pendingIntent.sideEffectClass === "workspace_write" ||
               (pendingIntent.toolName === "bash" && entry.preservesVerification !== true)))
            invalidate(position);
          committedByActionKey.set(entry.actionKey, { ...entry, intent: pendingIntent });
          lastPiCheckpointOffset = entry.piCheckpointOffset;
          // A verification command runs on a separate snapshot. Changes to the original
          // during verification must still require explicit adoption.
          if (pendingIntent.toolName === "verify") {
            verificationCommits.set(entry.actionSeq, position);
            unrecordedVerifications.set(entry.actionSeq, entry);
          } else {
            // A disposable shell cannot authorize drift in the original tree.
            if (!isolatedShell || pendingIntent.sideEffectClass === "workspace_write")
              lastCommittedWorkspaceDigest = entry.postWorkspaceDigest;
            replayStep = { intent: pendingIntent, resultRef: entry.resultRef,
              postWorkspaceDigest: entry.postWorkspaceDigest, piCheckpointOffset: entry.piCheckpointOffset };
          }
        }
        pendingIntent = undefined;
        recoverySeq = undefined;
        break;
      case "REPLAY_CLOSED":
        if (replayStep?.intent.actionSeq === entry.actionSeq) replayStep = undefined;
        break;
      case "PI_CHECKPOINT_ALIGNED":
        lastPiCheckpointOffset = entry.piCheckpointOffset;
        break;
      case "RECOVERY_DECISION_RECORDED":
        if (entry.actionSeq !== recoverySeq) throw new Error("Unmatched recovery decision.");
        recoveryDecisionsBySeq.set(entry.actionSeq, entry);
        if (pendingIntent && entry.decision === "accept_current" && pendingIntent.toolName !== "verify") {
          if (pendingIntent.sideEffectClass === "external_cmd") acceptedCommands.push(pendingIntent);
          replayStep = { intent: pendingIntent, postWorkspaceDigest: entry.workspaceDigest, piCheckpointOffset: lastPiCheckpointOffset };
        }
        if (pendingIntent?.toolName === "verify" && task.status === "awaiting_input") pausedVerification = true;
        recoverySeq = undefined;
        pendingIntent = undefined;
        lastCommittedWorkspaceDigest = entry.workspaceDigest;
        task.status = "paused";
        delete task.activePid;
        break;
      case "HUMAN_SIGNOFF_RECORDED": {
        const { clauseId, signedBy, signedAt, specVersion, workspaceTreeSha } = entry;
        (task.humanSignoffs ??= []).push({ clauseId, signedBy, signedAt, specVersion, workspaceTreeSha });
        break;
      }
      case "VERIFICATION_STARTED":
        wallStart ??= time;
        task.activePid = entry.pid;
        break;
      case "VERIFICATION_RECORDED": {
        // Pre-PR1-review records were written immediately after their matching commit.
        const seq = entry.actionSeq ?? (unrecordedVerifications.has(lastActionSeq) ? lastActionSeq : undefined);
        if (seq !== undefined && !unrecordedVerifications.delete(seq)) break;
        durations += entry.record.durationMs;
        if (!inTurn) closeWall();
        if (task.status !== "running") delete task.activePid;
        verificationOrder.set(entry.record, seq === undefined ? position : verificationCommits.get(seq)!);
        task.verifications.push(entry.record);
        if (finalization && (entry.record.workspaceDigest !== finalization.workspaceTreeSha ||
            entry.record.outcome !== "passed" || entry.record.snapshotMismatch || entry.record.streamComplete === false ||
            (entry.record.targetSource === "host_supplementary" && entry.record.checkOutcome !== "PASSED")))
          finalization = undefined;
        const { id, targetId, targetSource, command, exitCode, timedOut, outcome, verificationKind,
          passedTests, failedTests, skippedTests, zeroTestsDetected, workspaceDigest,
          codeTreeDigest, requirementsDigest, outputSnippet } = entry.record;
        const v = entry.record;
        if (v.specVersion === task.specVersion && v.targetSource === "host_supplementary")
          hostSupplementaryCheckedTrees.add(workspaceDigest);
        if (v.specVersion === task.specVersion && v.streamComplete !== undefined) {
          const prior = progressByTree.get(workspaceDigest) ?? emptyProgress();
          const signature = JSON.stringify([targetSource, targetId, v.checkOutcome ?? outcome]);
          if (!prior.outcomes.has(signature)) {
            const next = advanceProgress(prior, { tools: [], newVerificationOutcome: true });
            next.outcomes = new Set([...prior.outcomes, signature]);
            progressByTree.set(workspaceDigest, next);
          }
        }
        events.push({
          timestamp: entry.timestamp, turn: task.turns.length + Number(inTurn), type: "host_verification_recorded",
          details: {
            ...sanitizeUnknown({ verificationId: id, targetId, targetSource, command, exitCode, timedOut, outcome,
              verificationKind, passedTests, failedTests, skippedTests, zeroTestsDetected, workspaceDigest,
              codeTreeDigest, requirementsDigest }) as Record<string, unknown>,
            ...(v.streamComplete !== undefined && {
              targetSource: targetSource === "host_supplementary" ? targetSource :
                targetSource === "supplementary_agent_test" ? "cli_self_verify" : "host_required",
              streamComplete: v.streamComplete, rawOutputBytes: v.rawOutputBytes, rawOutputDigest: v.rawOutputDigest,
              assertionErrorDetected: v.assertionErrorDetected, checkOutcome: v.checkOutcome,
              passed: outcome === "passed" && v.streamComplete && !v.failedTests && !v.zeroTestsDetected &&
                !v.assertionErrorDetected && (!v.checkOutcome || v.checkOutcome === "PASSED"),
              checkDigest: v.checkDigest, preWorkspaceDigest: workspaceDigest, postWorkspaceDigest: v.postWorkspaceDigest,
              preCodeTreeDigest: codeTreeDigest, postCodeTreeDigest: v.postCodeTreeDigest,
              containerStopConfirmed: v.containerStopConfirmed, snapshotCleaned: v.snapshotCleaned, executed: true,
            }),
            // Keep the runner summary at the end of the already bounded verification snippet.
            outputSnippet: truncateSanitized(outputSnippet, 1600),
          },
        });
        if (pausedVerification && !entry.record.interrupted) {
          task.status = "awaiting_input";
          pausedVerification = false;
        }
        break;
      }
      case "TURN_ENDED":
        // Unlike an action's pre-result offset, this cursor includes Pi's
        // durable tool results and the assistant's final reply.
        if (entry.piCheckpointOffset !== undefined) {
          if (!Number.isSafeInteger(entry.piCheckpointOffset) || entry.piCheckpointOffset < lastPiCheckpointOffset)
            throw new Error("Invalid or regressing Pi checkpoint at turn end. Recover the original session.");
          lastPiCheckpointOffset = entry.piCheckpointOffset;
        }
        elapsed = Math.max(elapsed, entry.turn?.durationMs ?? 0);
        closeWall();
        replayStep = undefined;
        acceptedCommands.length = 0;
        if (entry.turn) {
          task.turns.push(entry.turn);
          task.protocolViolationsTotal += entry.turn.protocolViolations;
          if (!isolatedShell && recoverySeq === undefined) lastCommittedWorkspaceDigest = entry.turn.workspaceDigestAfter;
        }
        task.status = entry.status;
        terminal ||= entry.status === "aborted";
        if (entry.activePid) {
          // The same owner retains the lock for attached --verify, including teardown.
          task.activePid = entry.activePid;
          wallStart = time;
        } else delete task.activePid;
        break;
      case "TELEMETRY": {
        events.push(entry.event);
        if (!task.dynamicDecision || task.policy !== "adaptive") break;
        const { type, details: d } = entry.event;
        // A reused ID cannot prove an unambiguous, intent-free write denial.
        const id = typeof d.callId === "string" ? d.callId.trim() : "";
        if (type === "tool_start" && id && seenCalls.has(id)) finalization = undefined;
        if (id && (type === "tool_start" || type === "tool_end")) seenCalls.add(id);
        if (d.tool !== "bash" && !writeTools.has(String(d.tool))) break;
        if (type === "tool_start") {
          // Dynamic batches are serialized. A missing result cannot preserve green.
          if (activeTool) invalidate(position);
          if (finalization && d.preWorkspaceDigest !== finalization.workspaceTreeSha) finalization = undefined;
          activeTool = { callId: d.callId, tool: d.tool, pre: d.preWorkspaceDigest, code: d.preCodeTreeDigest,
            turn: entry.event.turn, agentTurn: d.agentTurn, start: position };
        } else if (type === "tool_end") {
          const paired = activeTool && d.callId && activeTool.callId === d.callId && activeTool.tool === d.tool &&
            activeTool.pre && activeTool.pre === d.preWorkspaceDigest && activeTool.pre === d.postWorkspaceDigest;
          const preserved = d.tool === "bash"
            ? activeTool?.safeBash && d.streamComplete === true && d.exitCode === 0 && !d.isError
            : !activeTool?.intent && d.tool !== "authorized_delete" && d.writeOutcome === "denied_pre_write";
          if (!paired || !preserved) invalidate(position);
          else if (finalization && activeTool && d.tool !== "bash") {
            finalization = id && Number.isSafeInteger(entry.event.turn) && activeTool.turn === entry.event.turn &&
              activeTool.agentTurn === d.agentTurn ? armFinalization(finalization, activeTool.code, d) : undefined;
          }
          activeTool = undefined;
        }
        break;
      }
      default: throw new Error("Unknown action log event.");
    }
  }
  task.verifications.sort((a, b) => (verificationOrder.get(a) ?? 0) - (verificationOrder.get(b) ?? 0));
  if (activeTool) invalidate(activeTool.start);
  if (invalidatedThrough >= 0) task.staleVerificationIds = task.verifications
    .filter(v => v.targetSource !== "host_supplementary" && (verificationOrder.get(v) ?? 0) <= invalidatedThrough)
    .map(v => v.id);
  const awaitingRecoveryDecision = recoverySeq !== undefined && !terminal;
  if (terminal || awaitingRecoveryDecision) {
    task.status = terminal ? "aborted" : "awaiting_recovery_decision";
    if (terminal) delete task.activePid;
  }
  if (task.status !== "paused") delete task.pauseReason;
  task.lastKnownWorkspaceFingerprint = lastCommittedWorkspaceDigest;
  closeWall();
  let committedCostNano = settledCostNano;
  for (const cost of unsettledCosts.values()) committedCostNano += cost.reserveNano;
  if (!Number.isSafeInteger(committedCostNano)) throw new Error("Cost exceeds ledger precision.");
  return { settledCostNano, committedCostNano, unsettledCosts, task, events, requestAttemptId, attemptIndex, originRequestId, lastDecision, explicitReads, progressByTree,
    finalization, hostSupplementaryCheckedTrees, supplementaryRepairRoundsBySignature, lastDecisionSeq, repairRounds, exploredFailureTree, failedExpansionTrees,
    reservedRequestsCount, unsettledRequestsCount: reservedRequests.size,
    consumedWallMs, expandPromptedTrees, expandedTrees, activeContainers, pendingIntent, awaitingRecoveryDecision, recoverySeq,
    specVersion: task.specVersion, lastActionSeq, committedByActionKey, lastPiCheckpointOffset, lastCommittedWorkspaceDigest,
    recoveryDecisionsBySeq, authorizations, reservedRequests, replayStep, acceptedCommands, unrecordedVerifications };
}

export function syncDirectory(dir: string): void {
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function writeDurable(file: string, data: string | Buffer, flags: "wx" | "a" = "wx"): void {
  const fd = fs.openSync(file, flags, 0o600);
  try {
    const bytes = Buffer.from(data);
    let pos = 0;
    while (pos < bytes.length) {
      const written = fs.writeSync(fd, bytes, pos, bytes.length - pos);
      if (!written) throw new Error("Short write.");
      pos += written;
    }
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  syncDirectory(path.dirname(file));
}

export function atomicWrite(file: string, data: string | Buffer): void {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeDurable(tmp, data);
  fs.renameSync(tmp, file);
  syncDirectory(path.dirname(file));
}

/** Only a malformed final line is recoverable. Never silently discard a valid suffix. */
export function readLogPrefix(file: string) {
  const bytes = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
  const entries: LogEntry[] = [];
  const decoder = new TextDecoder("utf8", { fatal: true });
  let offset = 0;
  while (offset < bytes.length) {
    const end = bytes.indexOf(10, offset);
    if (end < 0) break;
    try {
      const entry = JSON.parse(decoder.decode(bytes.subarray(offset, end)));
      if (typeof entry?.type !== "string" || typeof entry.timestamp !== "string") throw new Error("Invalid entry.");
      entries.push(entry);
    } catch {
      if (end + 1 < bytes.length) throw new Error(`Interior WAL corruption at byte ${offset}.`);
      break;
    }
    offset = end + 1;
  }
  return { entries, offset, tail: bytes.subarray(offset) };
}
