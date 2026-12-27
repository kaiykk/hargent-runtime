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
  requestId: string;
  requestSeq: number;
  reservedAt: string;
  wallElapsedSec: number;
}
export interface RequestSettlement {
  requestId: string;
  requestSeq: number;
  settledAt: string;
  durationMs: number;
  httpStatus?: number;
}
export type LocalCap = "paused_request_limit" | "paused_timeout";
export type RecordedDecision = Omit<Decision, "actualExecutedAction"> & {
  checkPassed?: boolean;
  actualExecutedAction: Decision["actualExecutedAction"] | "AWAIT_TURN_END" | "REQUIRE_EXPLICIT_VERIFY"
    | "AWAIT_USER" | "PAUSED" | "EXPAND_VERIFY_PROMPTED" | "EXPAND_VERIFY_SKIPPED";
};

export type DomainEvent =
  | { type: "TASK_CREATED"; task: TaskRecord; legacyEvents?: SanitizedTaskEvent[] }
  | { type: "CHECKPOINT_RESTORED"; taskId: string; workspacePath: string; piSessionFile: string;
      workspaceRoot: NonNullable<TaskRecord["workspaceRoot"]>; policy: NonNullable<TaskRecord["policy"]>;
      piCheckpointOffset: number }
  | { type: "TASK_PAUSED"; reason: string }
  | { type: "TASK_ABORTED"; reason: string }
  | SpecMutation // PR 1 records
  | { type: "AUTH_GRANTED"; grant: WriteAuthorizationGrant }
  | { type: "AUTH_REVOKED"; mutation: SpecMutation; specVersion: number }
  | { type: "AUTH_GRANTED"; authorizationId: string; scope: string }
  | { type: "AUTH_REVOKED"; authorizationId: string }
  | { type: "CONTAINER_RESERVED"; containerName: string }
  | { type: "CONTAINER_STARTED"; containerId: string; reservedName?: string }
  | { type: "CONTAINER_STOPPED"; containerId: string; reason: string; quiesced: true }
  // The initial WAL format only carried requestId.
  | ({ type: "REQUEST_RESERVED"; requestId: string } & Partial<RequestReservation>)
  | ({ type: "REQUEST_SETTLED"; requestId: string } & Partial<RequestSettlement>)
  | ({ type: "DECISION_RECORDED"; turn: number } & RecordedDecision)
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
  const expandPromptedTrees = new Set<string>();
  const expandedTrees = new Set<string>();
  let reservedRequestsCount = 0, lastDecisionSeq = 0, repairRounds = 0;
  let consumedWallMs = task.turns.reduce((sum, turn) => sum + turn.durationMs, 0);
  let wallStart: number | undefined;
  let inTurn = false;
  let elapsed = 0, durations = 0;
  const pending = new Map<string, { seq?: number; at: number }>();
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
    task.updatedAt = record.timestamp;
    const time = Date.parse(record.timestamp);
    if (wallStart !== undefined) elapsed = Math.max(elapsed, time - wallStart);
    // A single newline is the durable boundary for revocation AND its cause.
    // Replay legacy mutations conservatively with the same invalidation.
    const entry = record.type === "AUTH_REVOKED" && "mutation" in record ? record.mutation : record;
    if (entry.type === "REQUIREMENT_ADDED" || entry.type === "REQUIREMENT_SUPERSEDED" ||
        entry.type === "EXTERNAL_CHANGE_ADOPTED") {
      task.specVersion++;
      repairRounds = 0;
      expandPromptedTrees.clear();
      expandedTrees.clear();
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
        const { taskId, workspacePath, piSessionFile, workspaceRoot, policy } = entry;
        Object.assign(task, { taskId, workspacePath, piSessionFile, workspaceRoot, policy, detachedSource: true });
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
        }
        break;
      case "AUTH_REVOKED": authorizations.delete(entry.authorizationId); break;
      case "REQUEST_RESERVED":
        reservedRequestsCount++;
        if (entry.requestSeq !== undefined && entry.requestSeq !== reservedRequestsCount)
          throw new Error("Invalid request sequence.");
        reservedRequests.add(entry.requestId);
        pending.set(entry.requestId, { seq: entry.requestSeq, at: time });
        elapsed = Math.max(elapsed, Math.ceil((entry.wallElapsedSec ?? 0) * 1000) + 1);
        break;
      case "REQUEST_SETTLED": {
        const reservation = pending.get(entry.requestId);
        if (!reservation || reservation.seq !== entry.requestSeq) break;
        pending.delete(entry.requestId);
        reservedRequests.delete(entry.requestId);
        durations += Math.max(1, entry.durationMs ?? time - reservation.at);
        break;
      }
      case "DECISION_RECORDED": {
        const { type, turn, timestamp, ...decision } = entry;
        const tree = decision.stateVector.workspaceTreeSha;
        if (decision.actualExecutedAction === "EXPAND_VERIFY_PROMPTED") expandPromptedTrees.add(tree);
        if (decision.actualExecutedAction === "EXPAND_VERIFY" && expandPromptedTrees.has(tree) && decision.checkPassed)
          expandedTrees.add(tree);
        if (decision.actualExecutedAction === "BOUNDED_REPAIR") repairRounds++;
        if (decision.stateVector.allRequiredTargetsGreen && decision.stateVector.evidenceIntegrity === "passed")
          repairRounds = 0;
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
          committedByActionKey.set(entry.actionKey, { ...entry, intent: pendingIntent });
          lastPiCheckpointOffset = entry.piCheckpointOffset;
          // A verification command runs on a separate snapshot. Changes to the original
          // during verification must still require explicit adoption.
          if (pendingIntent.toolName === "verify") {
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
        verificationOrder.set(entry.record, seq ?? lastActionSeq + 0.5);
        task.verifications.push(entry.record);
        const { id, targetId, targetSource, command, exitCode, timedOut, outcome, verificationKind,
          passedTests, failedTests, skippedTests, zeroTestsDetected, workspaceDigest,
          codeTreeDigest, requirementsDigest, outputSnippet } = entry.record;
        events.push({
          timestamp: entry.timestamp, turn: task.turns.length + Number(inTurn), type: "host_verification_recorded",
          details: {
            ...sanitizeUnknown({ verificationId: id, targetId, targetSource, command, exitCode, timedOut, outcome,
              verificationKind, passedTests, failedTests, skippedTests, zeroTestsDetected, workspaceDigest,
              codeTreeDigest, requirementsDigest }) as Record<string, unknown>,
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
      case "TELEMETRY": events.push(entry.event); break;
      default: throw new Error("Unknown action log event.");
    }
  }
  task.verifications.sort((a, b) => (verificationOrder.get(a) ?? 0) - (verificationOrder.get(b) ?? 0));
  const awaitingRecoveryDecision = recoverySeq !== undefined && !terminal;
  if (terminal || awaitingRecoveryDecision) {
    task.status = terminal ? "aborted" : "awaiting_recovery_decision";
    if (terminal) delete task.activePid;
  }
  if (task.status !== "paused") delete task.pauseReason;
  task.lastKnownWorkspaceFingerprint = lastCommittedWorkspaceDigest;
  closeWall();
  return { task, events, lastDecisionSeq, repairRounds, reservedRequestsCount, unsettledRequestsCount: reservedRequests.size,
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
