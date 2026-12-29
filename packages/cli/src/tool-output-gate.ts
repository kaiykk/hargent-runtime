import { postCheckCommand } from "./post-check-command.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { EvidenceValidityTracker, analyzeVerificationOutput, observeToolAction, redactSecrets,
  type SanitizedTaskEvent } from "../../core/src/index.js";
import { classifyTurnProgress, emptyProgress, advanceProgress, limits, type ToolFact } from "../../core/src/working-set-progress.js";
import type { TaskStore } from "../../core/src/index.js";
import type { DurableActions } from "./durable-actions.js";
import { computeCodeTreeDigest, computeWorkspaceDigest } from "./workspace-manager.js";
import { readRegular } from "./pre-image.js";

const bytes = Buffer.byteLength;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const local = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const batchBytes = 24576, steerBytes = 1536;

function clip(s: string, n: number, tail = false) {
  const b = Buffer.from(s);
  if (n <= 0) return "";
  if (b.length <= n) return s;
  let i = tail ? b.length - n : n;
  while ((b[i]! & 192) === 128) i += tail ? 1 : -1;
  return (tail ? b.subarray(i) : b.subarray(0, i)).toString();
}

export function rawVerdict(command: string, raw: Buffer, exitCode: number | null, streamComplete: boolean,
  timedOut: boolean, secrets: readonly string[] = []) {
  const text = redactSecrets(raw.toString(), secrets);
  const tracker = new EvidenceValidityTracker();
  tracker.observeToolResult({ toolName: "bash", shellCommand: command, outputText: text,
    exitCode: exitCode ?? undefined, timedOut, isError: !streamComplete || exitCode !== 0 });
  const checks = tracker.getRecords();
  const analysis = analyzeVerificationOutput(command, exitCode, timedOut, text);
  const assertionErrorDetected = /\b(?:AssertionError|AssertionFailedError|ERR_ASSERTION)\b/.test(text);
  const evidenceEligible = streamComplete === true && !timedOut && checks.length > 0 &&
    observeToolAction("bash", command).categories.length > 0;
  const passed = evidenceEligible && exitCode === 0 && !assertionErrorDetected &&
    analysis.outcome === "passed" && checks.every(c => c.passed);
  const match = /AssertionError|AssertionFailedError|ERR_ASSERTION|Traceback|\bFAIL(?:ED)?\b|\d+ failed/i.exec(text);
  const firstFailureExcerpt = match ? clip(text.slice(Math.max(0, match.index - 80)), 768) : "";
  return Object.freeze({ rawOutputBytes: raw.length, rawOutputDigest: digest(text), streamComplete,
    evidenceEligible, passed, assertionErrorDetected, firstFailureExcerpt,
    passedTests: analysis.passedTests, failedTests: analysis.failedTests, zeroTestsDetected: analysis.zeroTestsDetected,
    checkOutcome: passed ? "PASSED" : timedOut ? "INCONCLUSIVE_TIMEOUT" :
      analysis.zeroTestsDetected ? "INCONCLUSIVE_ZERO_TESTS" : !streamComplete ? "RECOVERY_REQUIRED" : "FAILED_ASSERTION" });
}
export type VerificationVerdict = ReturnType<typeof rawVerdict>;

/** Owned by a locked task. Never look up a path supplied by the caller. */
export class ToolOutputGate {
  private readonly dir: string;
  private readonly ids = new Set<string>();
  private readonly first = new Map<string, string>();
  private readonly reads = new Map<string, { id: string; start: number; lines: number }[]>();
  private readonly verdicts = new Map<string, VerificationVerdict>();
  private left = batchBytes;
  private remaining = 1;
  private seq = 0;
  constructor(taskDir: string, private readonly secrets: readonly string[] = [], events: SanitizedTaskEvent[] = [], specVersion?: number) {
    this.dir = path.join(taskDir, "tool-outputs");
    fs.mkdirSync(this.dir, { mode: 0o700, recursive: true });
    if (!fs.lstatSync(this.dir).isDirectory()) throw new Error("Invalid spool directory");
    for (const { type, details: d } of events) {
      if (type !== "tool_end") continue;
      this.seq++;
      if (typeof d.spoolId === "string" && local.test(d.spoolId) && fs.existsSync(this.file(d.spoolId))) {
        this.ids.add(d.spoolId);
        // A new specification revokes localization. A new read must be able to establish it.
        if (d.tool === "read" && d.specVersion !== specVersion) continue;
        if (typeof d.readRange === "string" && typeof d.preWorkspaceDigest === "string" && typeof d.lineCount === "number")
          this.rememberRead(d.preWorkspaceDigest, d.readRange, d.spoolId, d.lineCount);
        if (typeof d.duplicateKey === "string" && !this.first.has(d.duplicateKey))
          this.first.set(d.duplicateKey, d.spoolId);
      }
    }
  }
  private file(id: string) { return path.join(this.dir, id + ".txt"); }
  private clean(raw: Buffer) { return redactSecrets(raw.toString(), this.secrets); }
  beginBatch(count: number) {
    this.left = batchBytes;
    this.remaining = Math.max(1, count);
    this.verdicts.clear();
  }
  steering(text: string) {
    const s = clip(redactSecrets(text, this.secrets), this.left);
    this.left -= bytes(s);
    return s;
  }
  verdict(id: string) { return this.verdicts.get(id); }
  private key(tool: string, tree: string, raw: Buffer, range?: string) {
    if (raw.length <= 1024 && !range) return;
    return digest(JSON.stringify([tool, tree, digest(this.clean(raw)), raw.length <= 1024 ? range : null]));
  }
  private rememberRead(tree: string, range: string, id: string, lines: number) {
    const [file, start] = range.split(":");
    const key = tree + ":" + file;
    const rows = this.reads.get(key) ?? [];
    rows.push({ id, start: Number(start), lines });
    this.reads.set(key, rows);
  }
  // Omit a subrange only when every requested line is present and identical.
  duplicateRead(tree: string, raw: Buffer, range: string) {
    const key = this.key("read", tree, raw, range);
    if (key && this.first.has(key)) return this.first.get(key);
    const [file, start] = range.split(":");
    const text = this.clean(raw);
    const count = text.split("\n").length;
    for (const prior of this.reads.get(tree + ":" + file) ?? []) {
      const offset = Number(start) - prior.start;
      if (offset < 0 || offset + count > prior.lines) continue;
      const lines = readRegular(this.file(prior.id)).toString().split("\n");
      if (lines.slice(offset, offset + count).join("\n") === text) return prior.id;
    }
  }
  project(input: { callId: string; tool: string; tree: string; raw: Buffer; error?: boolean; range?: string;
    verdict?: VerificationVerdict; notice?: string; streamComplete: boolean; replayed?: boolean }) {
    const { tool, raw, tree, verdict } = input;
    const text = this.clean(raw);
    const cleanId = redactSecrets(input.callId.trim(), this.secrets);
    let id = cleanId;
    this.seq++;
    while (!local.test(id) || this.ids.has(id) || fs.existsSync(this.file(id))) id = "step_" + this.seq++;
    this.ids.add(id);
    if (verdict && !input.replayed) this.verdicts.set(input.callId, verdict);
    const cap = input.error ? 4096 : tool === "read" ? 16384 : ["bash", "read_spool_slice"].includes(tool) ? 8192 : 4096;
    const window = Math.max(0, Math.min(cap, Math.floor((this.left - steerBytes) / Math.max(1, this.remaining--))));
    const duplicateKey = !input.error && !input.replayed && input.streamComplete && ["read", "bash"].includes(tool)
      ? this.key(tool, tree, raw, input.range) : undefined;
    const duplicate = duplicateKey && (input.range ? this.duplicateRead(tree, raw, input.range) : this.first.get(duplicateKey));
    const readRange = duplicateKey && !duplicate ? input.range : undefined;
    const lineCount = readRange ? text.split("\n").length : undefined;
    // Exclusive file creation and task-local registration also protect against stale ids on restart.
    fs.writeFileSync(this.file(id), text, { flag: "wx", mode: 0o600 });
    if (duplicateKey && !duplicate) this.first.set(duplicateKey, id);
    if (readRange && lineCount) this.rememberRead(tree, readRange, id, lineCount);
    const notice = clip(redactSecrets(input.notice ?? "", this.secrets), Math.floor(window / 4));
    const room = window - bytes(notice);
    let shown = text;
    if (duplicate) shown = "[DUPLICATE_OF:" + duplicate + " on unchanged tree " + tree.slice(0, 8) + ", " + raw.length + "B omitted]";
    else if (bytes(text) > room) {
      const lines = text.split("\n").length;
      const critical = clip([verdict?.firstFailureExcerpt, verdict?.passedTests != null ?
        "Tests: " + verdict.passedTests + " passed, " + verdict.failedTests + " failed" : ""]
        .filter(Boolean).join("\n"), Math.max(0, room - 320));
      const half = Math.max(0, Math.floor((room - bytes(critical) - 280) / 2));
      const head = clip(text, half), tail = clip(text, half, true);
      const body = head + "\n…\n" + critical + "\n…\n" + tail;
      const ref = (n: number) => "\n[SP_REF:" + id + " raw=" + raw.length + "B shown=" + n +
        "B lines=1-" + head.split("\n").length + "/" + lines + "]";
      let total = bytes(body + notice);
      for (let i = 0; i < 4; i++) total = bytes(body + notice + ref(total));
      shown = body + ref(total);
    }
    shown = clip(shown, room) + notice;
    const modelOutputBytes = bytes(shown);
    this.left -= modelOutputBytes;
    return { shown, telemetry: { spoolId: id, duplicateKey, readRange, lineCount, rawOutputBytes: raw.length,
      rawOutputDigest: digest(text), modelOutputBytes, messageDeltaBytes: modelOutputBytes,
      truncated: !duplicate && bytes(text) > room, streamComplete: input.streamComplete, duplicateOf: duplicate } };
  }
  slice(id: string, startLine: number, maxLines: number) {
    if (!local.test(id) || !this.ids.has(id) || !Number.isSafeInteger(startLine) || startLine < 1 ||
        !Number.isSafeInteger(maxLines) || maxLines < 1) throw new Error("Unknown spool reference or range.");
    try {
      if (!fs.lstatSync(this.dir).isDirectory()) throw new Error();
      const fd = fs.openSync(this.file(id), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1) throw new Error();
        return clip(fs.readFileSync(fd, "utf8").split("\n").slice(startLine - 1, startLine - 1 + maxLines).join("\n"), 8192);
      } finally { fs.closeSync(fd); }
    } catch { throw new Error("Unavailable spool reference."); }
  }
  tool(): ToolDefinition<any, any, any> {
    return { name: "read_spool_slice", label: "Inspect tool output",
      description: "Read lines from a prior SP_REF in this task. Does not authorize writes.",
      parameters: { type: "object", additionalProperties: false, required: ["callId", "startLine", "maxLines"],
        properties: { callId: { type: "string" }, startLine: { type: "integer" }, maxLines: { type: "integer" } } },
      execute: async (_, input) => {
        const p = input as { callId: string; startLine: number; maxLines: number };
        return { content: [{ type: "text", text: this.slice(p.callId, p.startLine, p.maxLines) }], details: {} };
      } };
  }
}

export const fileId = (taskId: string, rel: string) => digest(taskId + "\0" + rel);
export function readUnits(id: string, start: number, text: string) {
  if (!text) return [];
  const first = Math.floor((start - 1) / limits.bucketSize);
  const last = Math.floor((start - 2 + text.replace(/\n$/, "").split("\n").length) / limits.bucketSize);
  return Array.from({ length: Math.min(limits.maxReadUnits, last - first + 1) }, (_, i) => id + ":" + (first + i));
}

type ToolResult = Awaited<ReturnType<ToolDefinition<any, any, any>["execute"]>>;

/** Pi awaits tool_execution_end before constructing a toolResult message, including
 * validation errors that bypass execute/afterToolCall. Only touch this pending result. */
export class ToolIngress {
  readonly gate: ToolOutputGate;
  readonly facts: ToolFact[] = [];
  private readonly task;
  private raw?: Buffer;
  private startLine = 1;
  private target?: string;
  private denied = false;
  private command = "";
  private before = "";
  private codeBefore = "";
  private step = 0;
  private requestAttemptId?: string;
  private attemptIndex?: number;
  private originRequestId?: string;
  private check?: VerificationVerdict;
  private decisionSeq?: number;
  private seen = emptyProgress();
  constructor(private readonly store: TaskStore, private readonly taskId: string, actions: DurableActions,
    private readonly secrets: readonly string[]) {
    const state = store.project(taskId);
    this.task = state.task;
    this.secrets = [...secrets, store.getTaskDir(taskId), store.getStateDir(), this.task.source.repoPath];
    this.gate = new ToolOutputGate(store.getTaskDir(taskId), this.secrets, state.events, state.specVersion);
    this.step = state.events.filter(e => e.type === "tool_start").length;
    actions.confirmBash = result => {
      const d = result.details;
      if (!this.raw || result.isError || d?.exitCode !== 0 || d.exitCodeInferred || d.timedOut || d.aborted ||
          !d.isolatedCopy || !d.snapshotCleaned || !d.containerStopConfirmed ||
          d.workspace_digest !== this.codeBefore || this.before !== this.tree()) return false;
      // Long or redacted commands cannot be certified from the public receipt.
      if (this.command.length > 600 || redactSecrets(this.command, this.secrets) !== this.command) return false;
      const kind = postCheckCommand(this.command);
      if (kind === "inspection") return true;
      if (kind !== "test" || !observeToolAction("bash", this.command).canReportTests) return false;
      this.check = rawVerdict(this.command, this.raw, 0, true, false, this.secrets);
      return this.check.passed && Number(this.check.passedTests) > 0 && this.check.failedTests === 0;
    };
    actions.onDenial = proof => { this.denied = proof.preWorkspaceDigest === this.before; };
    actions.writer.onRead = (rel, raw, start) => {
      this.raw = raw;
      this.target = fileId(taskId, rel);
      this.startLine = start;
      return !this.gate.duplicateRead(this.before, raw, this.target + ":" + start);
    };
  }
  begin(count: number) {
    this.facts.length = 0;
    this.gate.beginBatch(count);
    const state = this.store.project(this.taskId);
    this.requestAttemptId = state.requestAttemptId;
    this.attemptIndex = state.attemptIndex;
    this.originRequestId = state.originRequestId;
    this.decisionSeq = state.lastDecisionSeq + 1;
    this.seen = state.progressByTree.get(this.tree()) ?? emptyProgress();
  }
  private tree() { return computeWorkspaceDigest(this.task.workspacePath, this.task.workspaceBaseCommit); }
  capture = (raw: Buffer) => { this.raw = raw; };
  start(args: { command?: string; path?: string }) {
    this.raw = undefined;
    this.check = undefined;
    this.startLine = 1;
    this.denied = false;
    this.command = typeof args?.command === "string" ? args.command : "";
    this.before = this.tree();
    this.codeBefore = computeCodeTreeDigest(this.task.workspacePath);
    const prefix = this.task.containerWorkdir + "/";
    const rel = typeof args?.path === "string" ? args.path : "";
    this.target = rel ? fileId(this.taskId, rel.startsWith(prefix) ? rel.slice(prefix.length) : rel.replace(/^\.\//, "")) : undefined;
    return { stepSeq: ++this.step, preWorkspaceDigest: this.before, preCodeTreeDigest: this.codeBefore };
  }
  end(tool: string, callId: string, result: ToolResult, error: boolean) {
    const postWorkspaceDigest = this.tree();
    const postCodeTreeDigest = computeCodeTreeDigest(this.task.workspacePath);
    const d = result.details ?? {};
    const replayed = !!d.replayed;
    const isWrite = ["write", "edit", "authorized_write", "authorized_edit", "authorized_delete"].includes(tool);
    const writeOutcome = !isWrite ? "not_a_write" : this.denied && this.before === postWorkspaceDigest ?
      "denied_pre_write" : !replayed && d.resultRef && !error ? "committed" : "unconfirmed";
    const streamComplete = !replayed && !d.recoveryRequired && !d.timedOut && !d.aborted &&
      (tool !== "bash" || (this.raw !== undefined && d.containerStopConfirmed === true &&
        d.snapshotCleaned === true && Number.isInteger(d.exitCode) && !d.exitCodeInferred));
    const fallback = result.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n");
    const raw = this.raw ?? Buffer.from(fallback);
    const test = tool === "bash" && observeToolAction("bash", this.command).attemptedCategories.length > 0;
    const verdict = test && !replayed ? this.check ?? rawVerdict(this.command, raw, d.exitCode, streamComplete, !!d.timedOut, this.secrets) : undefined;
    const range = tool === "read" && this.target ? this.target + ":" + this.startLine : undefined;
    const { shown, telemetry } = this.gate.project({ callId, raw, tree: this.before, tool, error, range, verdict,
      replayed, streamComplete, notice: [error && tool === "bash" && d.errorCode ? "\n[" + d.errorCode +
        " exit=" + (d.exitCode ?? "unknown") + "]" : "", d.governorNotice].filter(Boolean).join("\n") });
    result.content = [{ type: "text", text: shown }];
    delete result.structuredContent;
    // Do not let Pi's diagnostic detail objects carry an uncapped secondary copy.
    result.details = { resultRef: d.resultRef, replayed: d.replayed, replayActionSeq: d.replayActionSeq,
      exitCode: d.exitCode, errorCode: d.errorCode, timedOut: d.timedOut, aborted: d.aborted,
      isolatedCopy: d.isolatedCopy, containerStopConfirmed: d.containerStopConfirmed, snapshotCleaned: d.snapshotCleaned,
      workspace_digest: d.workspace_digest, recoveryRequired: d.recoveryRequired, unconfirmedReason: d.unconfirmedReason };
    const units = range && !error && !telemetry.duplicateOf && this.raw ? readUnits(this.target!, this.startLine, raw.toString()) : undefined;
    const fact: ToolFact = { tool, replayed, streamComplete, tree: this.before, readUnits: units,
      outputDigest: telemetry.rawOutputDigest, empty: !raw.toString().trim(), exitCode: d.exitCode,
      denied: writeOutcome === "denied_pre_write" || !!d.governorHardStop || d.errorCode === "ADMISSION_NARROWED",
      treeChanged: writeOutcome === "committed" && postWorkspaceDigest !== this.before };
    const turn = { tools: [fact] };
    const progress = classifyTurnProgress(turn, this.seen);
    this.seen = advanceProgress(this.seen, turn);
    this.facts.push(fact);
    const { firstFailureExcerpt: _excerpt, ...counts } = verdict ?? {} as Partial<VerificationVerdict>;
    return { ...telemetry, ...progress, ...counts, specVersion: this.task.specVersion, requestAttemptId: this.requestAttemptId,
      attemptIndex: this.attemptIndex, originRequestId: this.originRequestId,
      decisionSeq: this.decisionSeq, stepSeq: this.step, writeOutcome,
      targetFileId: this.target, lineBucket: range ? Math.floor((this.startLine - 1) / limits.bucketSize) : undefined,
      preWorkspaceDigest: this.before, postWorkspaceDigest, preCodeTreeDigest: this.codeBefore, postCodeTreeDigest,
      targetSource: test ? "cli_self_verify" : "none", checkOutcome: verdict?.checkOutcome ?? "NOT_APPLICABLE",
      ...(replayed && { passed: false, evidenceEligible: false }) };
  }
}
