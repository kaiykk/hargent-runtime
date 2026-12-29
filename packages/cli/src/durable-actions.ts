import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FileEntry, SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { atomicWrite, computeRequirementsDigest, type ActionDiagnostics, type ActionIntent, type ReplayStep, sanitizeUnknown, syncDirectory, truncateSanitized, type TaskRecord, type TaskStore } from "../../core/src/index.js";
import { computeCodeTreeDigest, computeWorkspaceDigest } from "./workspace-manager.js";
import { AuthorizedWriter } from "./authorized-writer.js";
import { capturePreImage } from "./pre-image.js";

type Tool = ToolDefinition<any, any, any>;
type Result = Awaited<ReturnType<Tool["execute"]>>;

export const isWriteTool = (name: string) => ["edit", "write", "authorized_edit", "authorized_write"].includes(name);

/** Whitelist diagnostic fields. Never persist an arbitrary error object, stack or tool payload here. */
export function actionDiagnostics(result: Result, isError: boolean, secrets: readonly string[]): ActionDiagnostics {
  const { exitCode, timedOut, aborted, isolatedCopy, containerStopConfirmed, errorCode, errorMessage,
    snapshotCleaned, cleanupError, unconfirmedReason } = result.details ?? {};
  const output = result.content?.find(c => c.type === "text")?.text ?? "";
  const message = isError ? truncateSanitized(errorMessage || output || "Tool failed", 600, secrets) : undefined;
  return { isError, exitCode, timedOut, aborted, isolatedCopy, containerStopConfirmed, snapshotCleaned,
    ...(cleanupError && { cleanupError: truncateSanitized(cleanupError, 600, secrets) }),
    ...(isError && { errorCode: truncateSanitized(errorCode || message?.match(/^[A-Z][A-Z_]+\b/)?.[0] || "TOOL_ERROR", 100, secrets),
      errorMessage: message }),
    ...(unconfirmedReason && { unconfirmedReason: truncateSanitized(unconfirmedReason, 200, secrets) }) };
}

export function* piRecords(bytes: Buffer): Generator<FileEntry> {
  const decoder = new TextDecoder("utf8", { fatal: true });
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(10, start);
    if (end < 0) throw new Error("Incomplete Pi session record. Recover the original session before checkpointing.");
    let entry;
    try { entry = JSON.parse(decoder.decode(bytes.subarray(start, end))); }
    catch { throw new Error("Invalid Pi session JSONL. Recover the original session before checkpointing."); }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid Pi session record.");
    yield entry;
    start = end + 1;
  }
}

export function actionKey(name: string, args: unknown): string {
  const canonical = JSON.stringify([name, args], (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export class DurableActions {
  private queue = Promise.resolve();
  private repairedSession = false;
  private replay?: ReplayStep;
  private pendingReplay?: { step: ReplayStep; toolCallId: string; offset: number };
  confirmBash?: (result: Result) => boolean;
  onDenial?: (proof: { writeOutcome: "denied_pre_write"; preWorkspaceDigest: string; postWorkspaceDigest: string }) => void;
  onUnconfirmed?: () => void;
  readonly writer: AuthorizedWriter;
  private beginWrite?: (paths: string[], grantId: string) => void;

  constructor(private readonly store: TaskStore, private readonly task: TaskRecord) {
    this.writer = new AuthorizedWriter(store, task, (paths, grantId) => {
      if (!this.beginWrite) throw new Error("No durable write in progress.");
      this.beginWrite(paths, grantId);
    });
  }

  /** Record the rejection even if Pi rejects malformed write arguments before its execution hook. */
  denyFinalizationWrite() {
    const { workspacePath, workspaceBaseCommit } = this.task;
    const preWorkspaceDigest = computeWorkspaceDigest(workspacePath, workspaceBaseCommit);
    const postWorkspaceDigest = computeWorkspaceDigest(workspacePath, workspaceBaseCommit);
    if (preWorkspaceDigest === postWorkspaceDigest)
      this.onDenial?.({ writeOutcome: "denied_pre_write", preWorkspaceDigest, postWorkspaceDigest });
  }

  wrap(tool: Tool, secrets: readonly string[]): Tool {
    return { ...tool, execute: (...args) => {
      const run = this.queue.then(() => this.execute(tool, args, secrets));
      this.queue = run.then(() => {}, () => {});
      return run;
    } };
  }

  private async execute(tool: Tool, args: Parameters<Tool["execute"]>, secrets: readonly string[]): Promise<Result> {
    const { taskId, workspacePath, workspaceBaseCommit, piSessionFile } = this.task;
    const dir = this.store.getTaskDir(taskId);
    this.store.assertWriter(taskId);
    const state = this.store.project(taskId);
    if (state.awaitingRecoveryDecision || state.task.status === "aborted" || args[2]?.aborted || this.store.cancellation(taskId))
      throw new Error("Action blocked pending cancellation or recovery.");
    const priorDecision = state.lastDecision;
    if (tool.name === "bash" && state.task.dynamicDecision && state.task.policy === "adaptive" &&
        priorDecision?.policy === "adaptive" && priorDecision.stateVector.weightsVersion === "v2" &&
        (priorDecision.chosenAction === "TARGETED_LOCATE_OR_PATCH" || priorDecision.stateVector.allocatableBudgetUsd === 0 ||
          (!priorDecision.stateVector.hasCodeEdits && priorDecision.route === "R5" && priorDecision.stateVector.allocatableRequests === 0 &&
           !priorDecision.legalActions.includes("EXPLORE_TARGETED")))) {
      return { isError: true, details: { errorCode: "ADMISSION_NARROWED", exitCode: 126 }, content: [{ type: "text",
        text: "ADMISSION_NARROWED: bash is blocked for this turn under narrowed admission; use read/read_spool_slice or an authorized edit, or stop for handoff" }] };
    }
    const digest = () => computeWorkspaceDigest(workspacePath, workspaceBaseCommit);
    const turnNumber = state.task.turns.length + 1;
    const { specVersion } = state;
    // Changing a timeout or Pi call ID does not change an interrupted command.
    const input = tool.name === "bash" ? (args[1] as { command: string }).command : args[1];
    const keyFor = (logicalStepIndex: number, preWorkspaceDigest: string, version: number | string = specVersion) =>
      actionKey(tool.name, [turnNumber, version, logicalStepIndex, preWorkspaceDigest, input]);
    const sameCall = (intent: ActionIntent) => intent.turnNumber === turnNumber &&
      (intent.specVersion === specVersion || intent.specVersion === computeRequirementsDigest(state.task.requirements)) &&
      intent.toolName === tool.name &&
      intent.actionKey === (intent.logicalStepIndex === undefined
        ? actionKey(tool.name, args[1]) // Legacy WAL, scoped by the original turn and sequence.
        : keyFor(intent.logicalStepIndex, intent.preWorkspaceDigest, intent.specVersion));
    // Only the first logical step after an interrupted, unacknowledged Pi call
    // can be a replay. Returning it consumes only the in-memory opportunity.
    const prior = this.replay;
    if (prior) {
      this.replay = undefined;
      const { intent, resultRef } = prior;
      const matches = state.replayStep?.intent.actionSeq === intent.actionSeq &&
        (intent.logicalStepIndex ?? intent.actionSeq) === state.lastActionSeq && sameCall(intent) && digest() === prior.postWorkspaceDigest;
      if (matches) {
        const cached = resultRef ? JSON.parse(fs.readFileSync(path.join(dir, resultRef), "utf8")) : undefined;
        const text = resultRef ? `Already committed (${resultRef}). ${cached.content[0]?.text ?? ""}`
          : "Current state accepted after interruption. The command was not repeated. Its original result is unknown.";
        const unknown = tool.name === "bash" ? { exitCode: null, workspace_digest: computeCodeTreeDigest(workspacePath) } : {};
        this.pendingReplay = { step: prior, toolCallId: args[0],
          offset: fs.statSync(piSessionFile, { throwIfNoEntry: false })?.size ?? 0 };
        return { content: [{ type: "text", text }], isError: cached ? cached.isError : true,
          details: { ...(cached?.details ?? unknown), resultRef, replayed: true, replayActionSeq: intent.actionSeq } };
      }
    }
    if (tool.name === "bash" && state.acceptedCommands.some(sameCall)) {
      return { content: [{ type: "text", text: "Accepted command was not repeated. A new turn is required." }],
        isError: true, details: { replayed: true, exitCode: null, workspace_digest: computeCodeTreeDigest(workspacePath) } };
    }
    if (tool.name === "read" || tool.name === "read_spool_slice") return tool.execute(...args);
    const seq = state.lastActionSeq + 1;
    let key = "";
    let started = false;
    let preWorkspaceDigest = "";
    const begin = (paths?: string[], grantId?: string) => {
      this.store.assertWriter(taskId);
      if (started || args[2]?.aborted || this.store.cancellation(taskId)) throw new Error("Action interrupted.");
      preWorkspaceDigest = digest();
      if (paths && preWorkspaceDigest !== state.lastCommittedWorkspaceDigest)
        throw new Error("WORKSPACE_DIVERGED: adopt the changed baseline first.");
      key = keyFor(seq, preWorkspaceDigest);
      const preImageRef = paths && capturePreImage(dir, workspacePath, seq, paths);
      this.store.append(taskId, { type: "ACTION_INTENT", actionSeq: seq, actionKey: key,
        turnNumber, specVersion, logicalStepIndex: seq, toolName: tool.name, toolCallId: truncateSanitized(args[0], 600, secrets),
        grantId, sideEffectClass: paths === undefined ? "external_cmd" : "workspace_write", preWorkspaceDigest, preImageRef });
      started = true;
    };
    if (tool.name === "bash") begin();
    else this.beginWrite = begin;
    const suspend = (result: Result, unconfirmedReason: string) => {
      const failed = { ...result, isError: true, details: { ...result.details, recoveryRequired: true, unconfirmedReason } };
      const diagnostics = actionDiagnostics(failed, true, secrets);
      try {
        this.store.append(taskId, { type: "RECOVERY_REQUIRED", actionSeq: seq, actionKey: key, ...diagnostics });
      } finally { this.onUnconfirmed?.(); }
      return { ...failed, details: { ...failed.details, ...diagnostics } };
    };
    let result: Result;
    try { result = await tool.execute(...args); }
    catch (err) {
      if (!started) {
        if (err instanceof Error && "writeOutcome" in err && err.writeOutcome === "denied_pre_write" &&
            "preWorkspaceDigest" in err && typeof err.preWorkspaceDigest === "string" &&
            "postWorkspaceDigest" in err && err.postWorkspaceDigest === err.preWorkspaceDigest)
          this.onDenial?.({ writeOutcome: "denied_pre_write", preWorkspaceDigest: err.preWorkspaceDigest,
            postWorkspaceDigest: err.postWorkspaceDigest });
        throw err;
      }
      const text = truncateSanitized(err instanceof Error ? err.message : String(err), 600, secrets);
      suspend({ content: [{ type: "text", text }], details: {} }, "ACTION_THREW");
      throw err; // Preserve the writer's rejection and rollback contract.
    } finally { this.beginWrite = undefined; }
    if (!started) return result;
    const details = result.details;
    if (tool.name === "bash" && details?.isolatedCopy === true && details.containerStopConfirmed === true &&
        details.snapshotCleaned !== true) {
      const errorMessage = truncateSanitized(details.cleanupError || "Snapshot removal was not confirmed.", 600, secrets);
      return suspend({ content: [{ type: "text", text: errorMessage }],
        details: { ...details, errorCode: "CLEANUP_FAILED", errorMessage } }, "CLEANUP_FAILED");
    }
    if (args[2]?.aborted || this.store.cancellation(taskId) || details?.aborted)
      return suspend({ ...result, details: { ...details, aborted: true } }, "ACTION_ABORTED");
    if (tool.name === "bash") {
      if (details?.isolatedCopy !== true) return suspend(result, "ISOLATION_UNCONFIRMED");
      if (details.containerStopConfirmed !== true) return suspend(result, "CONTAINER_STOP_UNCONFIRMED");
    } else if (details?.timedOut || details?.exitCode === 124 ||
        (result.structuredContent as { exit_code?: number } | undefined)?.exit_code === 124) {
      return suspend(result, "ACTION_TIMEOUT");
    }
    const postWorkspaceDigest = digest();
    if (tool.name === "bash" && postWorkspaceDigest !== preWorkspaceDigest)
      return suspend(result, "WORKSPACE_CHANGED");
    const resultRef = `action-results/${seq}.json`;
    this.store.assertWriter(taskId);
    fs.mkdirSync(path.join(dir, "action-results"), { recursive: true, mode: 0o700 });
    atomicWrite(path.join(dir, resultRef), JSON.stringify(sanitizeUnknown(result, secrets)));
    if (args[2]?.aborted || this.store.cancellation(taskId))
      return suspend({ ...result, details: { ...details, aborted: true } }, "ACTION_ABORTED");
    const piCheckpointOffset = fs.statSync(piSessionFile, { throwIfNoEntry: false })?.size ?? 0;
    this.store.append(taskId, { type: "ACTION_COMMITTED", actionSeq: seq, actionKey: key,
      postWorkspaceDigest, resultRef, piCheckpointOffset,
      ...(tool.name === "bash" && this.confirmBash && { preservesVerification: this.confirmBash(result) }),
      ...(result.isError && { diagnostics: actionDiagnostics(result, true, secrets) }) });
    this.writer.didCommit();
    return { ...result, details: { ...result.details, resultRef } };
  }

  /** Keep only complete Pi records. WAL recovery and source checks must already have succeeded. */
  prepareSession(): void {
    this.store.assertWriter(this.task.taskId);
    const file = this.task.piSessionFile;
    if (!fs.existsSync(file)) {
      // With an existing empty file Pi initializes and flushes a fresh header immediately.
      if (this.store.project(this.task.taskId).replayStep) atomicWrite(file, "");
      return;
    }
    const bytes = fs.readFileSync(file);
    let offset = 0;
    while (offset < bytes.length) {
      const end = bytes.indexOf(10, offset);
      if (end < 0) break;
      try { JSON.parse(bytes.subarray(offset, end).toString()); }
      catch { if (end + 1 < bytes.length) throw new Error("Interior Pi session corruption."); break; }
      offset = end + 1;
    }
    if (offset < bytes.length) atomicWrite(file, bytes.subarray(0, offset));
  }

  // Called after Pi has drained its events and disposed the session. A repaired
  // step keeps its recovery marker until a subsequent ordinary turn completes.
  syncTurn(paused = false): number | undefined {
    if (this.repairedSession) return undefined;
    const { taskId, piSessionFile } = this.task;
    this.store.assertWriter(taskId);
    if (paused && !fs.lstatSync(piSessionFile, { throwIfNoEntry: false })) return;
    const fd = fs.openSync(piSessionFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) throw new Error("Unsafe Pi session file.");
      fs.fsyncSync(fd);
      const bytes = fs.readFileSync(fd);
      let assistant = false;
      const pending = new Map<string, string>();
      for (const e of piRecords(bytes)) {
        if (!e.type || typeof e.type !== "string") throw new Error("Invalid Pi session entry.");
        if (e.type !== "message") continue;
        const msg = e.message;
        if (!msg || typeof msg.role !== "string") throw new Error("Invalid Pi message.");
        if (paused && pending.size && msg.role !== "toolResult") throw new Error("Missing Pi tool result.");
        if (paused && msg.role === "user") assistant = false;
        if (msg.role === "assistant") {
          assistant = true;
          if (!paused) continue;
          if (!Array.isArray(msg.content)) throw new Error("Invalid Pi assistant record.");
          for (const block of msg.content) {
            if (block.type !== "toolCall") continue;
            if (!block.id || !block.name || pending.has(block.id)) throw new Error("Invalid Pi tool call.");
            pending.set(block.id, block.name);
          }
        } else if (paused && msg.role === "toolResult") {
          if (!pending.has(msg.toolCallId) || pending.get(msg.toolCallId) !== msg.toolName)
            throw new Error("Unmatched Pi tool result.");
          pending.delete(msg.toolCallId);
        }
      }
      if (paused && bytes.length === st.size && (!assistant || pending.size)) return;
      if (!assistant || bytes.length !== st.size) throw new Error("Missing or incomplete Pi session at turn end.");
      syncDirectory(path.dirname(piSessionFile));
      return bytes.length;
    } finally { fs.closeSync(fd); }
  }

  // Pi dispatches message_end *before* appending it. At turn_end (or on
  // restart), only a complete on-disk tool result can acknowledge the step.
  acknowledgeReplay(): void {
    const pending = this.pendingReplay;
    if (pending && this.closePersistedReplay(pending.step, pending.offset, pending.toolCallId))
      this.pendingReplay = undefined;
  }

  private closePersistedReplay(step: ReplayStep, offset: number, toolCallId?: string): boolean {
    const { taskId, piSessionFile } = this.task;
    const { actionSeq } = step.intent;
    if ((fs.statSync(piSessionFile, { throwIfNoEntry: false })?.size ?? 0) <= offset) return false;
    const fd = fs.openSync(piSessionFile, "r");
    try {
      const bytes = fs.readFileSync(fd);
      // An older offset may land inside a newly initialized session record.
      if (offset && bytes[offset - 1] !== 10) offset = bytes.indexOf(10, offset) + 1 || bytes.length;
      while (offset < bytes.length) {
        const end = bytes.indexOf(10, offset);
        if (end < 0) break; // Never acknowledge a torn suffix, even if its JSON is parseable.
        const entry = JSON.parse(bytes.subarray(offset, end).toString());
        offset = end + 1;
        const message = entry.message;
        if (entry.type !== "message" || message?.role !== "toolResult" ||
            message.details?.resultRef !== step.resultRef) continue;
        const original = toolCallId === undefined && step.resultRef && message.toolCallId === step.intent.toolCallId;
        const replay = message.details?.replayed && message.details.replayActionSeq === actionSeq &&
          (toolCallId === undefined || message.toolCallId === toolCallId);
        if (!original && !replay) continue;
        fs.fsyncSync(fd);
        this.store.append(taskId, { type: "REPLAY_CLOSED", actionSeq });
        return true;
      }
      return false;
    } finally { fs.closeSync(fd); }
  }

  alignSession(session: SessionManager): void {
    const { taskId, piSessionFile } = this.task;
    this.store.assertWriter(taskId);
    const state = this.store.project(taskId);
    const step = state.replayStep;
    if (!step) return;
    const { intent, piCheckpointOffset } = step;
    const { actionSeq } = intent;
    const resultRef = step.resultRef ?? `accepted:${actionSeq}`;
    const entries = session.getEntries();
    if (this.closePersistedReplay(step, state.lastPiCheckpointOffset)) return;
    this.repairedSession = true;
    this.replay = step;
    if (entries.some(e => e.type === "custom_message" && e.customType === "hargent-recovery" &&
      (e.details as { resultRef?: string })?.resultRef === resultRef)) return;
    const data = step.resultRef && JSON.parse(fs.readFileSync(path.join(this.store.getTaskDir(taskId), resultRef), "utf8"));
    const text = step.resultRef
      ? `Recovered committed ${intent.toolName} (${resultRef}). Do not repeat this action. ${data.content[0]?.text ?? ""}`
      : `Accepted current state for interrupted ${intent.toolName} (${resultRef}). Result unknown. Do not repeat this action.`;
    session.appendCustomMessageEntry("hargent-recovery", text, true, { resultRef, actionSeq, piCheckpointOffset });
    const fd = fs.openSync(piSessionFile, "r");
    try {
      fs.fsyncSync(fd);
      this.store.append(taskId, { type: "PI_CHECKPOINT_ALIGNED", resultRef, piCheckpointOffset: fs.fstatSync(fd).size });
    } finally { fs.closeSync(fd); }
  }
}
