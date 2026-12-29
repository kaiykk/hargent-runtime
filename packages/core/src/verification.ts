import { commandTargetId, detectAssertionWeakening, evaluateReleaseGate, targetCommand, type ReleaseGateInput } from "./release-gate.js";
import crypto from "node:crypto";
import {
  observeToolAction,
  parseVerificationOutput,
  type ToolObservation,
  type VerificationCategory,
} from "./evidence-validity.js";
import { redactSecrets, truncateSanitized } from "./sanitize.js";
import type {
  DeliveryAssessment,
  ExecutionState,
  RepoConventionsStatus,
  SourceDriftInfo,
  TaskRecord,
  TaskRequirement,
  VerificationApplicability,
  VerificationEvidenceSummary,
  VerificationInterruptSignal,
  VerificationInvalidationReason,
  VerificationKind,
  VerificationOutcome,
  VerificationRecord,
  VerificationRecordSummary,
  VerificationState,
} from "./types.js";

export interface VerificationAnalysis {
  outcome: VerificationOutcome;
  verificationKind: VerificationKind;
  passedTests: number | null;
  failedTests: number | null;
  skippedTests?: number;
  zeroTestsDetected: boolean;
  outputSnippet: string;
}

/**
 * Deterministic digest of active task requirements (independent of timestamps).
 * Any newly added, edited, or superseded requirement changes this digest so older
 * verification evidence cannot be reused across changed requirements.
 */
export function computeRequirementsDigest(requirements: readonly TaskRequirement[]): string {
  const canonical = requirements
    .filter((r) => r.status !== "superseded")
    .map((r) => ({
      id: r.id,
      turn: r.turn,
      kind: r.kind,
      text: r.text.trim(),
      status: r.status,
    }));
  return crypto.createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

/** Both live tools and saved verification commands use this outcome classifier. */
export function analyzeVerificationOutput(
  command: string,
  exitCode: number | null,
  timedOut: boolean,
  rawOutput: string,
  extraSecrets: readonly string[] = [],
  interrupt?: { interrupted: boolean; signal?: VerificationInterruptSignal },
): VerificationAnalysis {
  return analyzeResult(observeToolAction("shell", command), exitCode, timedOut, rawOutput, extraSecrets, interrupt);
}

function analyzeResult(
  action: ReturnType<typeof observeToolAction>,
  exitCode: number | null,
  timedOut: boolean,
  rawOutput: string,
  extraSecrets: readonly string[],
  interrupt?: { interrupted: boolean; signal?: VerificationInterruptSignal },
): VerificationAnalysis {
  const parsed = parseVerificationOutput(rawOutput);
  const interrupted = interrupt?.interrupted;
  const warning = parsed.docsWarning && action.attemptedCategories.includes("docs_build");
  const outcome: VerificationOutcome =
    interrupted ? "interrupted" :
    timedOut || exitCode === 124 ? "timeout" :
    exitCode !== 0 || parsed.failed || parsed.embeddedFailure || warning ? "failed" :
    parsed.zero ? "no_tests" : "passed";
  const prefix = interrupted ? `Verification interrupted by ${interrupt.signal ?? "ABORT"} before completion.\n` : "";
  const counted = parsed.counted && (outcome !== "passed" || action.canReportTests);
  return {
    outcome,
    verificationKind: counted || outcome === "no_tests" ? "test_suite" : "command_only",
    passedTests: outcome === "no_tests" ? 0 : counted ? parsed.passed : null,
    failedTests: outcome === "no_tests" ? 0 : counted ? parsed.failed : null,
    skippedTests: counted ? parsed.skipped : undefined,
    zeroTestsDetected: !interrupted && parsed.zero,
    outputSnippet: truncateSanitized(prefix + rawOutput, 1600, extraSecrets),
  };
}

type Result = Pick<VerificationRecord,
  "verificationKind" | "outcome" | "passedTests" | "failedTests" | "zeroTestsDetected" | "snapshotMismatch"
> & Partial<Pick<VerificationRecord, "exitCode" | "timedOut" | "interrupted">>;

/** A successful command without a positive test count can satisfy lint, never a test suite. */
function resultState(result: Result): Exclude<VerificationState, "unverified" | "stale" | "verified_current"> | "test_pass" {
  if (result.snapshotMismatch) return "failed";
  if (result.interrupted || result.outcome === "interrupted") return "interrupted";
  if (result.timedOut || result.outcome === "timeout") return "timed_out";
  if (result.outcome === "no_tests") return "no_tests";
  if (result.outcome !== "passed" || result.failedTests || (result.exitCode !== undefined && result.exitCode !== 0)) return "failed";
  if (result.zeroTestsDetected || result.passedTests === 0) return "no_tests";
  if (result.verificationKind === "command_only" || (result.passedTests ?? 0) < 1) return "command_only";
  return "test_pass";
}

export interface ExecutedVerificationRecord {
  readonly category: VerificationCategory;
  readonly command: string;
  readonly passed: boolean;
  readonly editEpochAtRun: number;
  readonly timestampMs: number;
  readonly outputPreview: string;
}

export interface EvidenceFreshnessReport {
  readonly currentEditEpoch: number;
  readonly requiredCategories: readonly VerificationCategory[];
  readonly freshPassingCategories: readonly VerificationCategory[];
  readonly missingCategories: readonly VerificationCategory[];
  readonly staleCategories: readonly VerificationCategory[];
  readonly failedCategories: readonly VerificationCategory[];
  readonly allRequiredFreshAndPassing: boolean;
}

/** Turn-local guidance only. These observations cannot certify a workspace snapshot. */
export class EvidenceValidityTracker {
  private editEpoch = 0;
  private readonly records: ExecutedVerificationRecord[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  public getEditEpoch(): number { return this.editEpoch; }
  public getRecords(): readonly ExecutedVerificationRecord[] { return this.records; }

  public observeToolResult(event: ToolObservation) {
    const command = event.shellCommand ?? "";
    const action = observeToolAction(event.toolName, command);
    const { mutated, attemptedCategories } = action;
    let categories = action.categories;
    if (mutated) this.editEpoch++;
    if (attemptedCategories.length) {
      const exitCode = event.isError || event.background ? 1 : event.exitCode ?? 0;
      const analysis = analyzeResult(action, exitCode, !!event.timedOut, event.outputText ?? "", [], {
        interrupted: !!event.aborted,
      });
      // An ambiguous command can revoke prior evidence, never certify a pass.
      if (analysis.outcome !== "passed") categories = attemptedCategories;
      const state = resultState(analysis);
      for (const category of categories) {
        const needsTests = category === "unit_test" || category === "doctest";
        this.records.push({
          category, command: truncateSanitized(command, 240),
          passed: state === "test_pass" || (!needsTests && state === "command_only"),
          editEpochAtRun: this.editEpoch, timestampMs: this.now(),
          outputPreview: analysis.outputSnippet.slice(-300),
        });
      }
    }
    return { mutated, recordedCategories: categories };
  }

  public getFreshnessReport(required: readonly VerificationCategory[]): EvidenceFreshnessReport {
    const requiredCategories = [...new Set(required)];
    const freshPassingCategories: VerificationCategory[] = [];
    const missingCategories: VerificationCategory[] = [];
    const staleCategories: VerificationCategory[] = [];
    const failedCategories: VerificationCategory[] = [];
    for (const category of requiredCategories) {
      const latest = this.records.findLast(record => record.category === category);
      if (!latest) missingCategories.push(category);
      else if (latest.editEpochAtRun !== this.editEpoch) staleCategories.push(category);
      else if (latest.passed) freshPassingCategories.push(category);
      else failedCategories.push(category);
    }
    return {
      currentEditEpoch: this.editEpoch, requiredCategories, freshPassingCategories,
      missingCategories, staleCategories, failedCategories,
      allRequiredFreshAndPassing: requiredCategories.length === freshPassingCategories.length,
    };
  }
}

function deriveExecutionState(task: TaskRecord): ExecutionState {
  if (task.status === "awaiting_recovery_decision") return task.status;
  if (task.status === "aborted") return "aborted";
  if (task.status === "running") return "running";
  if (task.status === "paused") return "paused";
  if (task.status === "failed") return "failed";
  if (task.turns.length === 0) return "created";

  const lastTurn = task.turns[task.turns.length - 1]!;
  if (lastTurn.stopReason === "completed") return "completed";
  if (lastTurn.stopReason === "aborted") return "aborted";
  if (
    lastTurn.stopReason === "paused_signal" ||
    lastTurn.stopReason === "paused_max_turns" ||
    lastTurn.stopReason === "paused_escalation" ||
    lastTurn.stopReason === "paused_budget_limit" ||
    lastTurn.stopReason === "paused_request_limit" ||
    lastTurn.stopReason === "paused_timeout"
  ) {
    return "paused";
  }
  return "failed";
}

function isReusableTestCommandRecord(v: VerificationRecord): boolean {
  if (v.targetSource === "host_supplementary") return false;
  const isSuite = v.verificationKind === "test_suite" || (!v.verificationKind && resultState(v) === "test_pass");
  return isSuite && v.outcome !== "no_tests" && !v.zeroTestsDetected && !v.snapshotMismatch;
}

function sanitizeVerificationRecordForAssessment(v: VerificationRecord): VerificationRecord {
  return {
    ...v,
    command: redactSecrets(v.command),
    outputSnippet: redactSecrets(v.outputSnippet),
  };
}

function summarizeVerificationRecord(
  v: VerificationRecord,
  currentWorkspaceDigest: string | undefined,
  currentRequirementsDigest: string,
): VerificationRecordSummary {
  return {
    id: v.id,
    timestamp: v.timestamp,
    command: redactSecrets(v.command),
    recordedOutcome: v.outcome,
    verificationKind: v.verificationKind ?? "legacy",
    exitCode: v.exitCode,
    timedOut: v.timedOut,
    interrupted: Boolean(v.interrupted || v.outcome === "interrupted"),
    ...(v.interruptedSignal ? { interruptedSignal: v.interruptedSignal } : {}),
    ...(v.snapshotMismatch ? { snapshotMismatch: true } : {}),
    passedTests: v.passedTests,
    failedTests: v.failedTests,
    skippedTests: v.skippedTests,
    zeroTestsDetected: v.zeroTestsDetected,
    workspaceDigest: v.workspaceDigest,
    ...(v.requirementsDigest ? { requirementsDigest: v.requirementsDigest } : {}),
    matchesCurrentWorkspace:
      currentWorkspaceDigest !== undefined ? v.workspaceDigest === currentWorkspaceDigest : null,
    matchesCurrentRequirements: v.requirementsDigest
      ? v.requirementsDigest === currentRequirementsDigest
      : false,
  };
}

const applicability: Record<VerificationEvidenceSummary["currentState"], VerificationApplicability> = {
  unknown: "unknown",
  unverified: "unverified",
  stale: "stale",
  verified_current: "applicable_current_tests",
  command_only: "applicable_command_only",
  failed: "not_applicable_failed",
  interrupted: "not_applicable_interrupted",
  timed_out: "not_applicable_timed_out",
  no_tests: "not_applicable_no_tests",
};

function failureReason(record: VerificationRecord): VerificationInvalidationReason | undefined {
  if (record.snapshotMismatch) return "snapshot_mismatch";
  switch (resultState(record)) {
    case "test_pass": return undefined;
    case "command_only": return "command_only_no_test_summary";
    case "failed": return "verification_failed";
    case "interrupted": return "verification_interrupted";
    case "timed_out": return "verification_timed_out";
    case "no_tests": return "verification_no_tests";
  }
}

function describeEvidence(
  state: VerificationEvidenceSummary["currentState"],
  record: VerificationRecord | undefined,
  reasons: VerificationInvalidationReason[],
): string {
  if (!record) return "No verification command has been recorded for this task yet.";
  const label = `Verification ${record.id}`;
  switch (state) {
    case "unknown": return `${label} is historical. Current workspace digest is unavailable.`;
    case "verified_current": return `${label} passed ${record.passedTests} tests on the current workspace and active requirements.`;
    case "stale": return `${label} is STALE (${reasons.join(", ")}). Re-verification is required.`;
    case "command_only": return `${label} exited 0 without a recognized test-suite summary (command_only).`;
    case "interrupted": return `${label} was interrupted (${record.interruptedSignal ?? "ABORT"}) before completion.`;
    case "timed_out": return `${label} timed out before completion.`;
    case "no_tests": return `${label} executed 0 tests.`;
    case "failed": return record.snapshotMismatch
      ? `${label} aborted because the copied snapshot did not match the expected workspace.`
      : `${label} failed (exit=${record.exitCode}, failedTests=${record.failedTests ?? "unknown"}).`;
    default: return "Verification is required.";
  }
}

/** Project only decision facts. Runner commands, user text and diff contents stay on the host. */
export function buildReleaseGateInput(
  task: TaskRecord, workspaceTreeSha: string, hasDiff: boolean, diffText: string,
): ReleaseGateInput {
  const manifest = task.trustedManifest;
  const specVersion = task.specVersion ?? 1;
  const requirements = computeRequirementsDigest(task.requirements);
  const targets = manifest?.targets.map(({ targetId, clauseId, kind, source }) => ({ targetId, clauseId, kind, source })) ?? [];
  const verifications: ReleaseGateInput["verifications"] = [];
  const legacy = new Set<string>();
  const last = task.verifications.findLast(v => v.targetSource !== "supplementary_agent_test" && v.targetSource !== "host_supplementary");
  const vetoes = new Map<string, string>();
  const recheck = new Set<string>();
  const stale = new Set(task.staleVerificationIds);
  for (const v of task.verifications) {
    const state = v.streamComplete === false && v.outcome === "passed" ? "failed" : resultState(v);
    // Keep indices aligned with the immutable verification history. An inconclusive
    // execution invalidates all earlier targets, including convention checks.
    if (v.targetSource === "host_supplementary" && v.specVersion === specVersion) {
      const key = v.checkDigest ?? commandTargetId(v.command);
      if (v.checkOutcome === "FAILED_ASSERTION") vetoes.set(key, v.workspaceDigest);
      if (v.workspaceDigest === workspaceTreeSha && v.requirementsDigest === requirements) {
        if (v.checkOutcome === "PASSED" && state === "test_pass" && v.streamComplete &&
            vetoes.get(key) !== workspaceTreeSha) vetoes.delete(key);
        if (v.checkOutcome !== "PASSED" && v.checkOutcome !== "FAILED_ASSERTION") {
          for (const prior of verifications) prior.specVersion = 0;
          for (const t of targets) recheck.add(t.targetId);
        }
      }
    }
    const target = manifest?.targets.find(t => t.targetId === v.targetId && t.source === v.targetSource &&
      t.kind === v.targetKind && targetCommand(t) === v.command);
    const targetId = target?.targetId ?? commandTargetId(v.command);
    const source = manifest ? target?.source ?? "supplementary_agent_test" : v.targetSource ?? "human_confirmed";
    // Keep established suites across versions and check evidence freshness below. A zero-match
    // filter or interrupted diagnostic blocks only as the latest attempt or on an existing key.
    if (!manifest && source !== "supplementary_agent_test" &&
        (v === last || state === "failed" || state === "test_pass" ||
        ((state === "timed_out" || state === "interrupted") && observeToolAction("shell", v.command).canReportTests))) legacy.add(targetId);
    const tree = v.snapshotMismatch ? v.expectedWorkspaceDigest : v.workspaceDigest;
    // Missing requirement metadata on a pre-WAL failure can veto, never certify.
    const bound = !stale.has(v.id) && (v.requirementsDigest === requirements || (!manifest && !v.requirementsDigest && state === "failed")) &&
      (!v.workspaceTreeSha || v.workspaceTreeSha === tree);
    if (target && stale.has(v.id) && v.specVersion === specVersion && tree === workspaceTreeSha)
      recheck.add(targetId);
    if (target && bound && v.specVersion === specVersion && tree === workspaceTreeSha)
      recheck.delete(targetId);
    verifications.push({
      targetId, source, state, passedTests: v.passedTests, zeroTestsDetected: v.zeroTestsDetected,
      specVersion: bound ? v.specVersion ?? 1 : 0, workspaceTreeSha: tree ?? "",
    });
  }
  for (const targetId of legacy)
    targets.push({ targetId, clauseId: "", kind: "behavioral_test", source: "human_confirmed" });
  return {
    specVersion, workspaceTreeSha, executionState: deriveExecutionState(task), hasDiff,
    ...(vetoes.size && { supplementaryVeto: true, vetoOnCurrentTree: [...vetoes.values()].includes(workspaceTreeSha) }),
    ...(recheck.size && { needsRequiredRecheck: true }),
    ...(task.dynamicDecision && task.status === "awaiting_input" && !task.turns.at(-1)?.assistantSummary.trim() &&
      { emptySummary: true }),
    protocolViolation: task.protocolViolationsTotal > 0,
    workspaceDiverged: !!task.lastKnownWorkspaceFingerprint && task.lastKnownWorkspaceFingerprint !== workspaceTreeSha,
    targets, manifestBound: !!manifest, verifications,
    activeClauses: task.requirements.filter(r => r.status !== "superseded").map(r => r.id),
    humanSignoffClauses: [...(manifest?.humanSignoffClauses ?? [])],
    humanSignoffs: (task.humanSignoffs ?? []).filter(s => s.signedBy.trim() && Number.isFinite(Date.parse(s.signedAt)))
      .map(({ clauseId, specVersion, workspaceTreeSha }) => ({ clauseId, specVersion, workspaceTreeSha })),
    assertionWeakeningFindings: detectAssertionWeakening(diffText),
  };
}

/** The latest check for this exact workspace and requirement set supersedes earlier checks.
 * A failed snapshot copy targets the expected workspace, even when the actual digest differs. */
function resolveVerification(task: TaskRecord, currentWorkspaceDigest?: string,
  input = buildReleaseGateInput(task, currentWorkspaceDigest ?? "", false, ""), gate = evaluateReleaseGate(input)) {
  const currentRequirementsDigest = computeRequirementsDigest(task.requirements);
  const workspaceDiverged = currentWorkspaceDigest !== undefined && !!task.lastKnownWorkspaceFingerprint &&
    currentWorkspaceDigest !== task.lastKnownWorkspaceFingerprint;
  const history = task.verifications;
  const latestVerification = history.at(-1);
  const latestPassedVerification = history.findLast(v => v.targetSource !== "host_supplementary" && resultState(v) === "test_pass");
  // Prefer the latest unresolved target to an unrelated green test.
  const checks = input.verifications;
  const current = (i: number) => checks[i]!.source !== "supplementary_agent_test" &&
    checks[i]!.specVersion === input.specVersion && checks[i]!.workspaceTreeSha === currentWorkspaceDigest;
  const matching = history.findLast((_, i) => current(i) &&
    gate.perTargetResults[checks[i]!.targetId]?.outcome === "failed") ??
    history.findLast((_, i) => current(i) && checks[i]!.state === "test_pass" &&
      gate.perTargetResults[checks[i]!.targetId]?.outcome === "passed" &&
      gate.rows.buildAndBehavioral.passed) ??
    history.findLast((_, i) => current(i));
  const reusable = history.findLast(isReusableTestCommandRecord);
  const target = matching ?? latestPassedVerification ?? latestVerification;

  let state: VerificationEvidenceSummary["currentState"];
  if (!target) state = "unverified";
  else if (currentWorkspaceDigest === undefined) state = "unknown";
  else {
    const result = resultState(target);
    if (result !== "test_pass") state = result;
    else state = matching && !workspaceDiverged && !input.supplementaryVeto && gate.rows.buildAndBehavioral.passed ? "verified_current" : "stale";
  }

  const reasons: VerificationInvalidationReason[] = [];
  if (!target) reasons.push("no_verification_recorded");
  else {
    if (currentWorkspaceDigest === undefined) reasons.push("current_digest_unavailable");
    if (!target.requirementsDigest) reasons.push("missing_requirements_digest");
    else if ((target.specVersion ?? 1) !== (task.specVersion ?? 1) || target.requirementsDigest !== currentRequirementsDigest) reasons.push("requirements_changed");
    if (currentWorkspaceDigest !== undefined && target.workspaceDigest !== currentWorkspaceDigest) reasons.push("workspace_changed");
    const failure = failureReason(matching ?? latestVerification!);
    if (failure) reasons.push(failure);
  }
  if (workspaceDiverged) reasons.push("workspace_diverged");

  const applies = state === "verified_current";
  const followUp = task.requirements.some(r =>
    r.status !== "superseded" && (r.kind === "constraint" || r.kind === "review" || r.turn > 1));
  const repeatedCommandAfterRequirementChange = applies && followUp && history.some(v =>
    v.requirementsDigest !== currentRequirementsDigest && v.command.trim() === matching!.command.trim());
  const summarize = (v: VerificationRecord) => summarizeVerificationRecord(v, currentWorkspaceDigest, currentRequirementsDigest);
  const evidence: VerificationEvidenceSummary = {
    currentState: state,
    appliesToCurrentState: applies,
    applicability: applicability[state],
    invalidationReasons: reasons,
    applicabilitySummary: describeEvidence(state, target, reasons),
    needsReverification: !applies,
    ...(reusable ? { reproducibleCommand: redactSecrets(reusable.command) } : {}),
    ...(latestVerification ? { latestRecord: summarize(latestVerification) } : {}),
    ...(latestPassedVerification && latestPassedVerification !== latestVerification
      ? { latestPriorPassRecord: summarize(latestPassedVerification) } : {}),
    repeatedCommandAfterRequirementChange,
    ...(applies ? {
      coverageBoundaryNote: (repeatedCommandAfterRequirementChange
        ? "Verification re-ran the same command after requirements changed. " : "") +
        "Passing this command does not automatically prove full requirement coverage or human acceptance.",
    } : {}),
  };
  return { evidence, currentRequirementsDigest, workspaceDiverged, latestVerification, latestPassedVerification, matching };
}

export function buildVerificationEvidenceSummary(params: {
  task: TaskRecord;
  currentWorkspaceDigest?: string;
}): VerificationEvidenceSummary {
  return resolveVerification(params.task, params.currentWorkspaceDigest).evidence;
}

/**
 * Computes honest delivery readiness separating:
 * - tool/turn execution completion
 * - verification freshness bound to BOTH currentWorkspaceDigest AND currentRequirementsDigest
 * - recognized test-suite pass vs command-only exit 0
 * - final review readiness
 */
export function evaluateDeliveryStatus(
  task: TaskRecord,
  currentWorkspaceDigest: string,
  changedFiles: string[],
  sourceDrift?: SourceDriftInfo,
  repoConventions?: RepoConventionsStatus,
  diffText = "",
): DeliveryAssessment {
  const input = buildReleaseGateInput(task, currentWorkspaceDigest, changedFiles.length > 0, diffText);
  const releaseGate = evaluateReleaseGate(input);
  const { executionState } = input;
  const {
    evidence: verificationEvidence, currentRequirementsDigest, workspaceDiverged,
    latestVerification, latestPassedVerification, matching: latestMatchingVerification,
  } = resolveVerification(task, currentWorkspaceDigest, input, releaseGate);
  const verificationState = verificationEvidence.currentState;
  if (verificationState === "unknown") throw new Error("A workspace digest is required to assess delivery.");
  const verifiedByTests = verificationEvidence.appliesToCurrentState;
  const hasDiff = changedFiles.length > 0;
  const reasons: string[] = [];
  const uncoveredItems: string[] = [];
  const limitations: string[] = [];

  if (task.upstreamMode === "local_test_gateway") {
    limitations.push(
      "Real upstream model free-solving is UNVERIFIED in this run (executed via local controlled test gateway).",
    );
  }
  if (task.excludedSensitiveFiles.length > 0) {
    limitations.push(
      `Excluded ${task.excludedSensitiveFiles.length} sensitive file(s) from controlled copy: ${task.excludedSensitiveFiles.join(", ")}`,
    );
  }

  if (!verifiedByTests) reasons.push(verificationEvidence.applicabilitySummary);
  if (verificationState === "command_only") {
    const check = latestMatchingVerification ?? latestVerification!;
    uncoveredItems.push(`Command "${redactSecrets(check.command)}" exited 0 without recognized test case counts. Run a test suite before review.`);
  }

  if (workspaceDiverged) {
    reasons.push(
      `Controlled workspace diverged outside Hargent (expected ${task.lastKnownWorkspaceFingerprint.slice(0, 12)}, found ${currentWorkspaceDigest.slice(0, 12)}).`,
    );
    uncoveredItems.push("Reconcile external changes in controlled workspace before resuming or exporting.");
  }

  if (task.protocolViolationsTotal > 0) {
    reasons.push(
      `Detected ${task.protocolViolationsTotal} restricted inference gateway protocol violation(s).`,
    );
  }

  if (sourceDrift?.headChanged) {
    uncoveredItems.push(
      `Source repository HEAD moved since task start (${task.source.baseCommit.slice(0, 10)} -> ${sourceDrift.currentHead?.slice(0, 10) ?? "unknown"}); review changes before applying.`,
    );
  }
  if (sourceDrift && sourceDrift.overlappingDirtyFiles.length > 0) {
    uncoveredItems.push(
      `Source repository has uncommitted edits overlapping modified file(s): ${sourceDrift.overlappingDirtyFiles.join(", ")}`,
    );
  }

  if (verificationState !== "verified_current") {
    if (changedFiles.length > 0) {
      uncoveredItems.push(
        `Changed file(s) lack a fresh passing test verification on workspace ${currentWorkspaceDigest.slice(0, 12)} and requirements ${currentRequirementsDigest.slice(0, 12)}: ${changedFiles.join(", ")}`,
      );
    } else {
      uncoveredItems.push("Run an explicit test verification check before marking ready for review.");
    }
  }

  const unaddressedReviews = task.requirements.filter(
    (r) => r.kind === "review" && r.status === "active" && verificationState !== "verified_current",
  );
  for (const rev of unaddressedReviews) {
    uncoveredItems.push(`Review feedback ${rev.id} not yet freshly verified: ${redactSecrets(rev.text)}`);
  }

  // Keep the two historic CLI labels for recovery and stale legacy evidence.
  const reviewReadiness = releaseGate.verdict === "blocked_recovery" ? "awaiting_recovery_decision" :
    releaseGate.verdict === "stale" && !task.trustedManifest ? "needs_verification" : releaseGate.verdict;
  for (const row of Object.values(releaseGate.rows)) reasons.push(...row.reasons);
  if (executionState === "awaiting_recovery_decision")
    reasons.push(`Inspect the interrupted action, then run hargent recover ${task.taskId} --accept-current before continuing or delivering.`);
  if (executionState === "aborted") reasons.push("Task was explicitly aborted.");
  if (executionState === "running") reasons.push("Task turn is currently running.");
  const lastTurn = task.turns.at(-1);
  if (executionState === "failed") {
    const cat = lastTurn?.errorCategory ? `[${lastTurn.errorCategory}] ` : "";
    reasons.push(`Latest turn ended in failure: ${cat}${redactSecrets(lastTurn?.errorMessage ?? "unrecovered error")}`);
  }
  if (executionState === "paused")
    reasons.push(`Task is paused (${task.pauseReason ?? lastTurn?.stopReason ?? "paused"}); resume to complete work before review.`);
  if (!hasDiff && executionState === "completed") {
    reasons.push("Workspace has no diff relative to base.");
    uncoveredItems.push("Confirm whether a no-op change was intended before exporting.");
  }
  if (releaseGate.allowed) reasons.push("All release requirements passed on the current workspace and specification.");

  const activeRequirements = task.requirements
    .filter((r) => r.status !== "superseded")
    .map((r) => ({ ...r, text: redactSecrets(r.text) }));
  if (
    verificationEvidence.repeatedCommandAfterRequirementChange &&
    verificationEvidence.coverageBoundaryNote
  ) {
    limitations.push(verificationEvidence.coverageBoundaryNote);
  }

  return {
    executionState,
    verificationState,
    verifiedByTests,
    reviewReadiness,
    releaseGate,
    hasDiff,
    changedFiles,
    currentWorkspaceDigest,
    currentRequirementsDigest,
    workspaceDiverged,
    ...(latestVerification ? { latestVerification: sanitizeVerificationRecordForAssessment(latestVerification) } : {}),
    ...(latestPassedVerification
      ? { latestPassedVerification: sanitizeVerificationRecordForAssessment(latestPassedVerification) }
      : {}),
    verificationEvidence,
    activeRequirements,
    ...(repoConventions ? { repoConventions } : {}),
    reasons,
    uncoveredItems,
    limitations,
    sourceDrift,
  };
}
